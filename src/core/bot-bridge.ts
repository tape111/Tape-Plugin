import { createHmac } from 'node:crypto';
import type {
  AgentId,
  AppConfig,
  ApprovalMode,
  ApprovalRequest,
  BotStatusSnapshot,
  ChatMessage,
  ChatSession,
  EngineStatusSnapshot,
  HubStreamEvent,
} from '../shared/types';
import type { EngineManager } from './engine-manager';
import type { Logger } from './log';

export const TELEGRAM_API_BASE = 'https://api.telegram.org';
export const TELEGRAM_MAX_CHUNK = 3800;
const TELEGRAM_POLL_TIMEOUT_SECONDS = 10;
const TELEGRAM_RETRY_MS = 3000;
const TELEGRAM_REPLY_TIMEOUT_MS = 10 * 60 * 1000;

export interface BotBridgeDeps {
  getConfig: () => AppConfig;
  engineManager: EngineManager;
  logger?: Logger;
  onStatusChange?: (status: BotStatusSnapshot) => void;
}

type TelegramState = BotStatusSnapshot['telegram']['state'];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clip(text: string, max = 3600): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Splits long outbound messages on newline/space boundaries under Telegram's cap. */
export function chunkTelegramText(text: string, max = TELEGRAM_MAX_CHUNK): string[] {
  const source = String(text ?? '');
  if (!source) return [];
  if (source.length <= max) return [source];
  const chunks: string[] = [];
  let rest = source;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < Math.floor(max * 0.5)) cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * Official Feishu custom-bot signature:
 * `base64(hmac_sha256(key = "<timestamp>\n<secret>", data = ""))`.
 */
export function computeFeishuSignature(timestamp: string, secret: string): string {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

function formatApprovalRequest(request: ApprovalRequest): string {
  const lines = [
    '⏳ Tape 审批请求',
    `引擎: ${request.agent}`,
    `类型: ${request.kind} / ${request.risk}`,
    `标题: ${request.title}`,
    request.summary ? `说明: ${request.summary}` : '',
    `ID: ${request.id}`,
  ];
  return lines.filter(Boolean).join('\n');
}

function safeMessageText(message: ChatMessage | undefined): string {
  if (!message) return '';
  const text = (message.text ?? '').trim();
  if (text) return text;
  return (message.error ?? '').trim();
}

/**
 * Remote-control bridge for Telegram long polling plus one-way Feishu and
 * generic webhook notifications. The bridge never polls unless a token is
 * configured; inbound messages are routed into a dedicated session per chat.
 */
export class BotBridge {
  private readonly deps: BotBridgeDeps;
  private readonly logger?: Logger;

  private telegramState: TelegramState = 'stopped';
  private botUsername?: string;
  private telegramLastError?: string;
  private telegramLastActivityAt?: string;
  private feishuLastSentAt?: string;
  private feishuLastError?: string;
  private genericLastSentAt?: string;
  private genericLastError?: string;

  private telegramController: AbortController | null = null;
  private telegramOffset = 0;
  private polling = false;
  private stopped = true;

  /** chatId -> local session id and the reverse index used for notifications. */
  private readonly chatSessions = new Map<string, string>();
  private readonly sessionChats = new Map<string, string>();
  private readonly telegramApprovals = new Map<string, { chatId: string; sessionId: string }>();
  private readonly knownChats = new Set<string>();

  constructor(deps: BotBridgeDeps) {
    this.deps = deps;
    this.logger = deps.logger;
  }

  getStatus(): BotStatusSnapshot {
    return {
      telegram: {
        state: this.telegramState,
        ...(this.botUsername ? { botUsername: this.botUsername } : {}),
        ...(this.telegramLastError ? { lastError: this.telegramLastError } : {}),
        ...(this.telegramLastActivityAt
          ? { lastActivityAt: this.telegramLastActivityAt }
          : {}),
      },
      feishu: {
        enabled: this.deps.getConfig().bots?.feishu?.enabled === true,
        ...(this.feishuLastSentAt ? { lastSentAt: this.feishuLastSentAt } : {}),
        ...(this.feishuLastError ? { lastError: this.feishuLastError } : {}),
      },
      genericWebhook: {
        enabled: this.deps.getConfig().bots?.genericWebhook?.enabled === true,
        ...(this.genericLastSentAt ? { lastSentAt: this.genericLastSentAt } : {}),
        ...(this.genericLastError ? { lastError: this.genericLastError } : {}),
      },
    };
  }

  private notifyStatus(): void {
    try {
      this.deps.onStatusChange?.(this.getStatus());
    } catch {
      // Status listeners must never break the bridge.
    }
  }

  private setTelegramState(state: TelegramState, error?: string): void {
    const changed = this.telegramState !== state || this.telegramLastError !== error;
    this.telegramState = state;
    if (error) this.telegramLastError = error;
    else if (state !== 'error') delete this.telegramLastError;
    if (changed) this.notifyStatus();
  }

  private touchTelegramActivity(): void {
    this.telegramLastActivityAt = new Date().toISOString();
  }

  private telegramConfig(): NonNullable<AppConfig['bots']>['telegram'] | undefined {
    return this.deps.getConfig().bots?.telegram;
  }

  private async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await globalThis.fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    this.stop();
    this.stopped = false;
    const telegram = this.telegramConfig();
    if (!telegram?.enabled || !telegram.botToken) {
      this.setTelegramState('stopped');
      this.notifyStatus();
      return;
    }

    this.telegramController = new AbortController();
    const signal = this.telegramController.signal;
    this.setTelegramState('connecting');
    this.notifyStatus();
    void this.runTelegramLoop(telegram.botToken, signal);
  }

  stop(): void {
    this.stopped = true;
    this.polling = false;
    this.telegramApprovals.clear();
    if (this.telegramController) {
      this.telegramController.abort();
      this.telegramController = null;
    }
    this.telegramState = 'stopped';
    this.notifyStatus();
  }

  async restart(): Promise<BotStatusSnapshot> {
    this.stop();
    await this.start();
    return this.getStatus();
  }

  isPolling(): boolean {
    return this.polling;
  }

  // -------------------------------------------------------------------------
  // Telegram polling
  // -------------------------------------------------------------------------

  private async runTelegramLoop(token: string, signal: AbortSignal): Promise<void> {
    this.polling = true;
    try {
      await this.fetchBotIdentity(token, signal).catch(() => undefined);
      while (!signal.aborted) {
        try {
          const updates = await this.fetchTelegramUpdates(token, signal);
          if (signal.aborted) return;
          this.setTelegramState('connected');
          for (const update of updates) {
            if (signal.aborted) return;
            await this.handleTelegramUpdate(update, false);
            this.telegramOffset = Math.max(this.telegramOffset, this.updateOffset(update));
          }
        } catch (error) {
          if (signal.aborted || this.stopped) return;
          const message = error instanceof Error ? error.message : String(error);
          this.setTelegramState('error', message);
          this.logger?.warn(`telegram polling error: ${message}`);
          await this.sleep(TELEGRAM_RETRY_MS, signal);
        }
      }
    } finally {
      this.polling = false;
      if (!signal.aborted) this.setTelegramState('stopped');
    }
  }

  private updateOffset(update: unknown): number {
    const id = asNumber(asRecord(update)?.update_id);
    return id === undefined ? this.telegramOffset : id + 1;
  }

  private async fetchBotIdentity(token: string, signal: AbortSignal): Promise<void> {
    const response = await globalThis.fetch(`${TELEGRAM_API_BASE}/bot${token}/getMe`, {
      method: 'GET',
      signal,
    });
    if (!response.ok) return;
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; result?: { username?: string; first_name?: string } }
      | null;
    const username = data?.result?.username;
    if (typeof username === 'string' && username.trim()) {
      this.botUsername = username.trim();
      this.notifyStatus();
    }
  }

  private async fetchTelegramUpdates(
    token: string,
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const query = new URLSearchParams({
      timeout: String(TELEGRAM_POLL_TIMEOUT_SECONDS),
      offset: String(this.telegramOffset),
      allowed_updates: JSON.stringify(['message', 'callback_query']),
    });
    const response = await globalThis.fetch(
      `${TELEGRAM_API_BASE}/bot${token}/getUpdates?${query.toString()}`,
      { method: 'GET', signal },
    );
    if (!response.ok) {
      throw new Error(`Telegram getUpdates HTTP ${response.status}`);
    }
    const data = (await response.json()) as {
      ok?: boolean;
      result?: unknown[];
      description?: string;
    };
    if (data?.ok === false) {
      throw new Error(data.description || 'Telegram getUpdates failed');
    }
    return Array.isArray(data?.result) ? data.result : [];
  }

  private async telegramApi(
    method: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    const token = this.telegramConfig()?.botToken;
    if (!token) return false;
    const response = await this.fetchWithTimeout(
      `${TELEGRAM_API_BASE}/bot${token}/${method}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      10_000,
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Telegram ${method} HTTP ${response.status}${detail ? `: ${clip(detail, 300)}` : ''}`);
    }
    return true;
  }

  /** Sends one (possibly chunked) text message back to a Telegram chat. */
  async sendTelegramText(
    chatId: string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<boolean> {
    const chunks = chunkTelegramText(text);
    if (chunks.length === 0) return false;
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        await this.telegramApi('sendMessage', {
          chat_id: chatId,
          text: chunks[index],
          disable_web_page_preview: true,
          ...(replyMarkup && index === chunks.length - 1 ? { reply_markup: replyMarkup } : {}),
        });
      }
      this.touchTelegramActivity();
      if (this.polling || this.telegramState === 'connecting') {
        this.setTelegramState('connected');
      } else {
        this.notifyStatus();
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.telegramLastError = message;
      this.logger?.warn(`telegram send failed: ${message}`);
      this.notifyStatus();
      return false;
    }
  }

  private approvalKeyboard(requestId: string): Record<string, unknown> {
    return {
      inline_keyboard: [
        [
          { text: '✅ 允许一次', callback_data: `approve:${requestId}` },
          { text: '❌ 拒绝', callback_data: `deny:${requestId}` },
        ],
      ],
    };
  }

  private async notifyTelegramApproval(request: ApprovalRequest): Promise<void> {
    const chatId = this.sessionChats.get(request.sessionId);
    if (!chatId || this.chatSessions.get(chatId) !== request.sessionId || !this.telegramChatAllowed(chatId)) return;
    const changes = request.details.fileChanges;
    const reviewText = changes?.map(({ path, before, after }) =>
      `${path}\n${before === null ? '新建' : `修改前\n${before}`}\n修改后\n${after}`,
    ).join('\n\n');
    const text = `${formatApprovalRequest(request)}\n\n${reviewText ?? ''}`;
    if (!reviewText || request.details.followUpCommand || request.risk !== 'low' || text.length > TELEGRAM_MAX_CHUNK) {
      await this.sendTelegramText(chatId, '此项操作需要在 Tape 桌面端审核。');
      return;
    }
    const sent = await this.sendTelegramText(chatId, text, this.approvalKeyboard(request.id));
    if (sent && this.deps.engineManager.approvalBroker.listPendingApprovals().some((item) => item.id === request.id)) {
      this.telegramApprovals.set(request.id, { chatId, sessionId: request.sessionId });
    }
  }

  private telegramChatAllowed(chatId: string): boolean {
    const telegram = this.telegramConfig();
    return Boolean(telegram?.enabled && telegram.allowedChatIds?.some((id) => String(id) === chatId));
  }

  private telegramActor(chat: Record<string, unknown> | undefined, from: Record<string, unknown> | undefined) {
    const chatId = String(chat?.id ?? '');
    const userId = String(from?.id ?? '');
    return chat?.type === 'private' && from?.is_bot !== true && userId === chatId && this.telegramChatAllowed(chatId)
      ? { channel: 'telegram' as const, chatId, userId }
      : undefined;
  }

  private resolveTelegramApproval(requestId: string, allow: boolean, actor: NonNullable<ReturnType<BotBridge['telegramActor']>>) {
    const delivery = this.telegramApprovals.get(requestId);
    if (!delivery || actor.chatId !== delivery.chatId || this.chatSessions.get(actor.chatId) !== delivery.sessionId) {
      return { ok: false, error: '此审批卡未发送到当前会话，或已过期。' };
    }
    return this.deps.engineManager.approvalBroker.resolve(requestId, allow ? 'allow_once' : 'deny', undefined, undefined, actor);
  }

  private async answerCallback(callbackQueryId: string, text: string): Promise<void> {
    try {
      await this.telegramApi('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text: clip(text, 180),
      });
    } catch {
      // Answering the spinner is best-effort.
    }
  }

  /**
   * Handles one Telegram update. Exposed so tests (and future transports) can
   * drive the same command/message routing without running the poll loop.
   */
  async handleTelegramUpdate(update: unknown, waitForReply = true): Promise<void> {
    const record = asRecord(update);
    if (!record) return;

    const callback = asRecord(record.callback_query);
    if (callback) {
      await this.handleTelegramCallback(callback);
      return;
    }

    const message = asRecord(record.message) ?? asRecord(record.edited_message);
    if (!message) return;
    const chat = asRecord(message.chat);
    const actor = this.telegramActor(chat, asRecord(message.from));
    if (!actor) return;
    const { chatId } = actor;

    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (!text) {
      await this.sendTelegramText(chatId, '目前仅支持文本消息。');
      return;
    }

    this.knownChats.add(chatId);
    const [commandRaw, ...args] = text.split(/\s+/);
    const command = commandRaw.toLowerCase();
    if (command === '/start' || command === '/help') {
      await this.sendTelegramText(
        chatId,
        [
          'Tape Bot 已就绪。',
          '/status 查看引擎状态',
          '/new 开启新会话',
          '/approve <id> 允许审批',
          '/deny <id> 拒绝审批',
          '/lead <任务> 以 Lead 模式执行',
        ].join('\n'),
      );
      return;
    }
    if (command === '/status') {
      await this.sendTelegramText(chatId, this.formatEngineStatus());
      return;
    }
    if (command === '/new') {
      this.chatSessions.delete(chatId);
      const session = this.ensureSession(chatId);
      await this.sendTelegramText(chatId, `已开启新会话：${session.id}`);
      return;
    }
    if (command === '/approve' || command === '/deny') {
      const requestId = args[0];
      if (!requestId) {
        await this.sendTelegramText(chatId, `用法：${command} <requestId>`);
        return;
      }
      const decision = command === '/approve' ? 'allow_once' : 'deny';
      const result = this.resolveTelegramApproval(requestId, decision === 'allow_once', actor);
      await this.sendTelegramText(chatId, result.ok ? `已处理审批：${decision}` : `审批处理失败：${result.error ?? requestId}`);
      return;
    }

    const leadMatch = text.match(/^\/lead\s+([\s\S]+)$/i);
    const prompt = leadMatch ? leadMatch[1].trim() : text;
    if (!prompt) return;
    const reply = this.dispatchPrompt(chatId, prompt, leadMatch !== null);
    if (waitForReply) await reply;
    else void reply.catch((error: Error) => this.logger?.warn(`telegram reply failed: ${error.message}`));
  }

  private async handleTelegramCallback(callback: Record<string, unknown>): Promise<void> {
    const data = typeof callback.data === 'string' ? callback.data : '';
    const callbackId = typeof callback.id === 'string' ? callback.id : '';
    const message = asRecord(callback.message);
    const actor = this.telegramActor(asRecord(message?.chat), asRecord(callback.from));
    const match = data.match(/^(approve|deny):(.+)$/);
    if (!match || !actor) {
      if (callbackId) await this.answerCallback(callbackId, '无法识别的操作');
      return;
    }
    const [, action, requestId] = match;
    const result = this.resolveTelegramApproval(requestId, action === 'approve', actor);
    if (callbackId) {
      await this.answerCallback(callbackId, result.ok ? '已处理' : '审批已失效');
    }
    if (result.ok) {
      await this.sendTelegramText(
        actor.chatId,
        result.ok ? `已${action === 'approve' ? '允许' : '拒绝'}：${requestId}` : `审批处理失败：${result.error ?? ''}`,
      );
    }
  }

  private formatEngineStatus(): string {
    const statuses = this.deps.engineManager.getEngineStatuses() as EngineStatusSnapshot[];
    const lines = statuses.map((status) => {
      const stateLabel = status.state === 'idle'
        ? '空闲'
        : status.state === 'running'
          ? '运行中'
          : status.state === 'rate_limited'
            ? '限流'
            : status.state === 'error'
              ? '错误'
              : '未配置';
      return `${status.agent}: ${stateLabel} (运行 ${status.activeJobs}, 排队 ${status.queuedJobs})`;
    });
    return ['Tape 引擎状态', ...lines].join('\n');
  }

  private telegramTarget(): { workspace: string; agent: AgentId; approvalMode: ApprovalMode } {
    const config = this.deps.getConfig();
    const telegram = config.bots?.telegram;
    const workspace =
      (typeof telegram?.defaultWorkspace === 'string' && telegram.defaultWorkspace.trim()) ||
      config.defaultWorkspace;
    const agent: AgentId =
      telegram?.defaultAgent === 'codex' || telegram?.defaultAgent === 'dsh'
        ? telegram.defaultAgent
        : 'anti';
    const approvalMode: ApprovalMode = telegram?.approvalMode ?? 'ask';
    return { workspace, agent, approvalMode };
  }

  private ensureSession(chatId: string): ChatSession {
    const existingId = this.chatSessions.get(chatId);
    if (existingId) {
      const existing = this.deps.engineManager.getSession(existingId);
      if (existing) {
        this.sessionChats.set(existing.id, chatId);
        return existing;
      }
    }
    const { workspace, agent } = this.telegramTarget();
    const session = this.deps.engineManager.createSession(workspace, agent);
    this.chatSessions.set(chatId, session.id);
    this.sessionChats.set(session.id, chatId);
    return session;
  }

  private async dispatchPrompt(chatId: string, prompt: string, lead: boolean): Promise<void> {
    let sessionId: string | undefined;
    let messageId: string | undefined;
    try {
      const session = this.ensureSession(chatId);
      sessionId = session.id;
      const { agent, approvalMode } = this.telegramTarget();
      if (lead) {
        const result = this.deps.engineManager.sendLeadTask({
          sessionId: session.id,
          leadAgent: agent,
          prompt,
          approvalMode,
        }, false);
        messageId = result.messageId;
      } else {
        const result = this.deps.engineManager.sendMessage({
          sessionId: session.id,
          agent,
          prompt,
          approvalMode,
        }, false);
        messageId = result.messageId;
      }
      this.touchTelegramActivity();
      this.setTelegramState('connected');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.warn(`telegram dispatch failed: ${message}`);
      await this.sendTelegramText(chatId, `执行失败：${message}`);
      return;
    }
    if (!sessionId || !messageId) return;
    const reply = await this.waitForAssistantReply(sessionId, messageId);
    await this.sendTelegramText(
      chatId,
      reply.status === 'completed'
        ? reply.text || '（没有返回文本）'
        : `⚠️ 执行${reply.status === 'failed' ? '失败' : '结束'}：${reply.text || reply.status}`,
    );
  }

  private async waitForAssistantReply(
    sessionId: string,
    messageId: string,
    timeoutMs = TELEGRAM_REPLY_TIMEOUT_MS,
  ): Promise<{ status: ChatMessage['status'] | 'timeout'; text: string }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const session = this.deps.engineManager.getSession(sessionId);
      const message = session?.messages.find((entry) => entry.id === messageId);
      if (
        message?.status === 'completed' ||
        message?.status === 'failed' ||
        message?.status === 'canceled' ||
        message?.status === 'rate_limited'
      ) {
        return { status: message.status, text: safeMessageText(message) };
      }
      // Lightweight engine mocks / legacy records may omit a terminal status but
      // already carry the final assistant text.
      if (message && !message.status && safeMessageText(message)) {
        return { status: 'completed', text: safeMessageText(message) };
      }
      await this.sleep(800);
    }
    return { status: 'timeout', text: '等待回复超时' };
  }

  // -------------------------------------------------------------------------
  // Feishu / generic webhook
  // -------------------------------------------------------------------------

  private async postFeishu(text: string): Promise<{ ok: boolean; detail: string }> {
    const feishu = this.deps.getConfig().bots?.feishu;
    const url = feishu?.webhookUrl?.trim();
    if (!url) return { ok: false, detail: '未配置 Feishu Webhook URL' };
    if (!/^https?:\/\//i.test(url)) return { ok: false, detail: 'Feishu Webhook URL 必须是 http/https' };

    const timestamp = String(Math.floor(Date.now() / 1000));
    const payload: Record<string, unknown> = {
      msg_type: 'text',
      content: { text: clip(text, 4000) },
    };
    if (feishu?.secret) {
      payload.timestamp = timestamp;
      payload.sign = computeFeishuSignature(timestamp, feishu.secret);
    }
    try {
      const response = await this.fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        10_000,
      );
      if (!response.ok) {
        throw new Error(`Feishu HTTP ${response.status}`);
      }
      this.feishuLastSentAt = new Date().toISOString();
      delete this.feishuLastError;
      this.notifyStatus();
      return { ok: true, detail: 'Feishu Webhook 发送成功' };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.feishuLastError = detail;
      this.notifyStatus();
      return { ok: false, detail };
    }
  }

  private async sendFeishuNotification(text: string): Promise<void> {
    if (this.deps.getConfig().bots?.feishu?.enabled !== true) return;
    await this.postFeishu(text);
  }

  private async postGeneric(
    event: string,
    data: Record<string, unknown> = {},
  ): Promise<{ ok: boolean; detail: string }> {
    const generic = this.deps.getConfig().bots?.genericWebhook;
    const url = generic?.url?.trim();
    if (!url) return { ok: false, detail: '未配置 Generic Webhook URL' };
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, detail: 'Generic Webhook URL 必须是 http/https' };
    }
    const payload = {
      source: 'tape',
      event,
      ts: new Date().toISOString(),
      ...data,
    };
    try {
      const response = await this.fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        10_000,
      );
      if (!response.ok) {
        throw new Error(`Generic webhook HTTP ${response.status}`);
      }
      this.genericLastSentAt = new Date().toISOString();
      delete this.genericLastError;
      this.notifyStatus();
      return { ok: true, detail: 'Generic Webhook 发送成功' };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.genericLastError = detail;
      this.notifyStatus();
      return { ok: false, detail };
    }
  }

  private async sendGenericNotification(
    event: string,
    data: Record<string, unknown> = {},
  ): Promise<void> {
    if (this.deps.getConfig().bots?.genericWebhook?.enabled !== true) return;
    await this.postGeneric(event, data);
  }

  // -------------------------------------------------------------------------
  // Hub events
  // -------------------------------------------------------------------------

  /** Triggers outbound approval / completion / schedule notifications. */
  async handleHubEvent(event: HubStreamEvent): Promise<void> {
    try {
      if (event.type === 'approval_resolved') {
        if (typeof event.payload.requestId === 'string') this.telegramApprovals.delete(event.payload.requestId);
        return;
      }
      const config = this.deps.getConfig();
      if (event.type === 'approval_requested') {
        const request = event.payload.request as ApprovalRequest | undefined;
        if (!request?.id || request.aiReviewPending) return;
        if (config.bots?.feishu?.notifyOnApproval !== false) {
          await this.sendFeishuNotification(formatApprovalRequest(request));
        }
        if (config.bots?.genericWebhook?.notifyOnApproval !== false) {
          await this.sendGenericNotification('approval_requested', {
            requestId: request.id,
            sessionId: request.sessionId,
            agent: request.agent,
            kind: request.kind,
            risk: request.risk,
            title: request.title,
            summary: request.summary,
          });
        }
        if (this.telegramConfig()?.enabled && this.telegramConfig()?.botToken) {
          await this.notifyTelegramApproval(request);
        }
        return;
      }

      if (event.type === 'message_status') {
        const status = event.payload.status;
        if (status !== 'completed' && status !== 'failed') return;
        const session = event.sessionId
          ? this.deps.engineManager.getSession(event.sessionId)
          : null;
        const message = session?.messages.find((entry) => entry.id === event.messageId);
        const summary = [
          status === 'completed' ? '✅ Tape 任务完成' : '❌ Tape 任务失败',
          session?.title ? `会话: ${session.title}` : '',
          safeMessageText(message) ? `内容: ${clip(safeMessageText(message), 600)}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        if (config.bots?.feishu?.notifyOnComplete !== false) {
          await this.sendFeishuNotification(summary);
        }
        if (config.bots?.genericWebhook?.notifyOnComplete !== false) {
          await this.sendGenericNotification(status === 'completed' ? 'turn_completed' : 'turn_failed', {
            sessionId: event.sessionId,
            messageId: event.messageId,
            agent: event.agent,
            status,
            text: clip(safeMessageText(message), 1200),
          });
        }
        if (
          event.sessionId &&
          this.telegramConfig()?.enabled &&
          this.telegramConfig()?.botToken
        ) {
          const chatId = this.sessionChats.get(event.sessionId);
          if (chatId) await this.sendTelegramText(chatId, summary);
        }
        return;
      }

      if (event.type === 'schedule_updated') {
        const tasks = Array.isArray(event.payload.tasks) ? event.payload.tasks : [];
        const enabledCount = tasks.filter(
          (task) => asRecord(task)?.enabled === true,
        ).length;
        const summary = `🕒 Tape 调度更新：共 ${tasks.length} 个任务，${enabledCount} 个启用`;
        if (config.bots?.feishu?.notifyOnSchedule !== false) {
          await this.sendFeishuNotification(summary);
        }
        if (config.bots?.genericWebhook?.notifyOnSchedule !== false) {
          await this.sendGenericNotification('schedule_updated', {
            taskCount: tasks.length,
            enabledCount,
          });
        }
        if (this.telegramConfig()?.enabled && this.telegramConfig()?.botToken) {
          const chats = this.knownChats.size > 0
            ? [...this.knownChats]
            : (this.telegramConfig()?.allowedChatIds ?? []).map((id) => String(id));
          for (const chatId of chats) {
            await this.sendTelegramText(chatId, summary);
          }
        }
      }
    } catch (error) {
      this.logger?.warn(
        `bot event notification failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Connection tests
  // -------------------------------------------------------------------------

  async testConnection(
    channel: 'telegram' | 'feishu' | 'genericWebhook',
  ): Promise<{ ok: boolean; detail: string }> {
    if (channel === 'telegram') {
      const token = this.telegramConfig()?.botToken?.trim();
      if (!token) return { ok: false, detail: '未配置 Telegram Bot Token' };
      try {
        const response = await this.fetchWithTimeout(
          `${TELEGRAM_API_BASE}/bot${token}/getMe`,
          { method: 'GET' },
          5000,
        );
        if (!response.ok) {
          return { ok: false, detail: `Telegram getMe HTTP ${response.status}` };
        }
        const data = (await response.json()) as {
          ok?: boolean;
          result?: { username?: string };
          description?: string;
        };
        if (data?.ok === false) {
          return { ok: false, detail: data.description || 'Telegram getMe 失败' };
        }
        const username = data?.result?.username;
        if (typeof username === 'string' && username) this.botUsername = username;
        return {
          ok: true,
          detail: username ? `已连接 @${username}` : 'Telegram 连接成功',
        };
      } catch (error) {
        return {
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }

    if (channel === 'feishu') {
      return this.postFeishu('Tape 连接测试：Feishu Webhook 正常');
    }

    return this.postGeneric('test', { detail: 'Tape Generic Webhook 连接测试' });
  }
}
