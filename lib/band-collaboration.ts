import { randomUUID } from "node:crypto";
import {
  AgentFinding,
  AgentMessage,
  AgentName,
  HumanGate,
  MessageTransport,
  RiskLevel,
  Verdict,
} from "@/lib/types/review";

interface BandRelayResponse {
  transport: MessageTransport;
}

interface BandMessageRecipient {
  id?: string;
  handle?: string;
}

interface BandSendMessageResponse {
  data?: {
    success?: boolean;
    recipients?: BandMessageRecipient[];
  };
}

interface BandRawMessage {
  id?: string;
  message_id?: string;
  content?: string;
  inserted_at?: string;
  created_at?: string;
  createdAt?: string;
  message?: {
    content?: string;
  };
}

interface BandListMessagesResponse {
  // Band API returns data as a direct array: { "data": [...], "metadata": {...} }
  data?: BandRawMessage[] | {
    messages?: BandRawMessage[];
    items?: BandRawMessage[];
  };
}

interface BandChatRoomSummary {
  id?: string;
  chat_id?: string;
  chatId?: string;
}

interface BandListChatsResponse {
  data?: BandChatRoomSummary[] | {
    chats?: BandChatRoomSummary[];
    items?: BandChatRoomSummary[];
  };
}

interface AgentRouting {
  id?: string;
  handle?: string;
  apiKey?: string;
}

interface RelayConfig {
  chatRoomId?: string;
  triggerAgentApiKey?: string;
  statusAgentApiKey?: string;
  userApiKey?: string;
  coordinator: AgentRouting;
  risk: AgentRouting;
  impact: AgentRouting;
  recovery: AgentRouting;
  redTeam: AgentRouting;
  policy: AgentRouting;
}

interface RelayOptions {
  idempotencyKey?: string;
  maxAttempts?: number;
  chatRoomId?: string;
}

interface ParsedBandMessage {
  raw: BandRawMessage;
  content: string;
  parsedReviewId?: string;
  reviewTag?: string;
}

export interface BandReviewStatus {
  reviewId: string;
  completed: boolean;
  startedAt?: string;
  verdict?: Verdict;
  riskLevel?: RiskLevel;
  humanGate?: HumanGate;
  finding?: AgentFinding;
  message?: Omit<AgentMessage, "via">;
}

export interface BandHealthStatus {
  ok: boolean;
  configuration: {
    chatRoomConfigured: boolean;
    readApiKeyConfigured: boolean;
    coordinatorConfigured: boolean;
    specialistsConfigured: boolean;
    policyConfigured: boolean;
  };
  api: {
    reachable: boolean;
    statusCode?: number;
    error?: string;
    sampleMessageCount?: number;
  };
}

export interface BandRoomOverviewItem {
  id: string;
  isPrimary: boolean;
  staleCandidate: boolean;
}

export interface BandRoomsOverview {
  ok: boolean;
  primaryRoomId?: string;
  autoCreateRoomEnabled: boolean;
  roomCount: number;
  rooms: BandRoomOverviewItem[];
}

export class BandRelayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BandRelayError";
  }
}

const reviewRoomById = new Map<string, string>();
const BAND_FETCH_TIMEOUT_MS = Number(process.env.CAB_BAND_FETCH_TIMEOUT_MS ?? "8000");

async function bandFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = BAND_FETCH_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(input, {
      ...init,
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new BandRelayError(`Band request timed out after ${timeoutMs}ms.`);
    }

    throw error;
  } finally {
    clearTimeout(timeoutHandle);
  }
}

function truncate(text: string, maxLength: number = 500): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength)}...`;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseRiskLevel(content: string): RiskLevel | undefined {
  const match = content.match(/\b(CRITICAL|HIGH|MEDIUM|LOW)\b/i);
  if (!match) {
    return undefined;
  }

  return match[1].toUpperCase() as RiskLevel;
}

function parseVerdict(content: string): Verdict | undefined {
  const explicit = content.match(
    /\b(?:BINDING\s+VERDICT|FINAL\s+VERDICT|VERDICT)\b\s*[:\-]?\s*(APPROVED_WITH_CONDITIONS|HUMAN_REVIEW_REQUIRED|APPROVED|REJECTED)\b/i
  );
  if (explicit) {
    return explicit[1].toUpperCase() as Verdict;
  }

  const lineAnchored = content.match(
    /(?:^|\n)\s*Verdict\s*:\s*(APPROVED_WITH_CONDITIONS|HUMAN_REVIEW_REQUIRED|APPROVED|REJECTED)\b/i
  );
  if (lineAnchored) {
    return lineAnchored[1].toUpperCase() as Verdict;
  }

  return undefined;
}

function parseReviewId(content: string): string | undefined {
  const match = content.match(/\bReview\s*ID\s*:\s*([a-zA-Z0-9-]{8,})\b/i);
  if (!match) {
    return undefined;
  }

  return match[1].trim();
}

function parseReviewTag(content: string): string | undefined {
  const match = content.match(/\[(CR-[^\]\s]+)\]/i);
  if (!match) {
    return undefined;
  }

  return match[1].toUpperCase();
}

function toHumanGate(verdict: Verdict): HumanGate {
  if (verdict === "HUMAN_REVIEW_REQUIRED") {
    return {
      required: true,
      status: "PENDING",
      reason: "Awaiting human approval after Policy Engine verdict.",
    };
  }

  return {
    required: false,
    status: "NOT_REQUIRED",
  };
}

function getRelayConfig(): RelayConfig {
  return {
    chatRoomId: process.env.BAND_CHAT_ROOM_ID,
    triggerAgentApiKey: process.env.BAND_TRIGGER_AGENT_API_KEY,
    statusAgentApiKey: process.env.BAND_STATUS_AGENT_API_KEY,
    userApiKey: process.env.BAND_USER_API_KEY,
    coordinator: {
      id: process.env.CAB_COORDINATOR_AGENT_ID ?? process.env.BAND_AGENT_ID,
      handle: process.env.CAB_COORDINATOR_HANDLE ?? process.env.BAND_MENTION_HANDLE,
      apiKey: process.env.CAB_COORDINATOR_API_KEY ?? process.env.BAND_RELAY_TOKEN,
    },
    risk: {
      id: process.env.RISK_ANALYST_AGENT_ID,
      handle: process.env.RISK_ANALYST_HANDLE,
      apiKey: process.env.RISK_ANALYST_API_KEY,
    },
    impact: {
      id: process.env.IMPACT_ANALYST_AGENT_ID,
      handle: process.env.IMPACT_ANALYST_HANDLE,
      apiKey: process.env.IMPACT_ANALYST_API_KEY,
    },
    recovery: {
      id: process.env.RECOVERY_ANALYST_AGENT_ID,
      handle: process.env.RECOVERY_ANALYST_HANDLE,
      apiKey: process.env.RECOVERY_ANALYST_API_KEY,
    },
    redTeam: {
      id: process.env.RED_TEAM_ANALYST_AGENT_ID,
      handle: process.env.RED_TEAM_ANALYST_HANDLE,
      apiKey: process.env.RED_TEAM_ANALYST_API_KEY,
    },
    policy: {
      id: process.env.POLICY_ENGINE_AGENT_ID,
      handle: process.env.POLICY_ENGINE_HANDLE,
      apiKey: process.env.POLICY_ENGINE_API_KEY,
    },
  };
}

function shouldAutoCreateRoom(): boolean {
  return (process.env.CAB_AUTO_CREATE_ROOM ?? "false").toLowerCase() === "true";
}

function resolveChatRoomId(
  config: RelayConfig,
  reviewId?: string,
  explicitChatRoomId?: string
): string | undefined {
  if (explicitChatRoomId) {
    return explicitChatRoomId;
  }

  if (reviewId) {
    const mapped = reviewRoomById.get(reviewId);
    if (mapped) {
      return mapped;
    }
  }

  return config.chatRoomId;
}

function resolveRoomOwnerApiKey(config: RelayConfig): string | undefined {
  return (
    config.triggerAgentApiKey
    ?? config.coordinator.apiKey
    ?? config.userApiKey
  );
}

function parseCreatedChatRoomId(responseBody: unknown): string | undefined {
  if (!responseBody || typeof responseBody !== "object") {
    return undefined;
  }

  const body = responseBody as {
    data?: {
      id?: string;
    };
  };

  return body.data?.id;
}

function collectParticipantIds(config: RelayConfig): string[] {
  const ids = [
    config.coordinator.id,
    config.risk.id,
    config.impact.id,
    config.recovery.id,
    config.redTeam.id,
    config.policy.id,
  ].filter((value): value is string => Boolean(value));

  return [...new Set(ids)];
}

async function addParticipantToRoom(
  chatRoomId: string,
  participantId: string,
  ownerApiKey: string
): Promise<void> {
  const response = await bandFetch(
    `https://app.band.ai/api/v1/agent/chats/${chatRoomId}/participants`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": ownerApiKey,
      },
      body: JSON.stringify({
        participant: {
          participant_id: participantId,
          role: "member",
        },
      }),
      cache: "no-store",
    }
  );

  if (response.ok) {
    return;
  }

  // Treat known duplicate/already-member responses as success.
  if (response.status === 409 || response.status === 422) {
    return;
  }

  const errorBody = truncate(await response.text());
  throw new BandRelayError(
    `Band participant add failed for ${participantId}: ${response.status} ${response.statusText}: ${errorBody}`
  );
}

async function createBandChatRoom(reviewId: string, config: RelayConfig): Promise<string> {
  const ownerApiKey = resolveRoomOwnerApiKey(config);
  if (!ownerApiKey) {
    throw new BandRelayError(
      "Band room creation requires BAND_USER_API_KEY, BAND_TRIGGER_AGENT_API_KEY, or CAB_COORDINATOR_API_KEY."
    );
  }

    const createResponse = await bandFetch(
    "https://app.band.ai/api/v1/agent/chats",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": ownerApiKey,
      },
      body: JSON.stringify({
        chat: {},
      }),
      cache: "no-store",
    }
  );

  if (!createResponse.ok) {
    const errorBody = truncate(await createResponse.text());
    throw new BandRelayError(
      `Band room creation HTTP error ${createResponse.status} ${createResponse.statusText}: ${errorBody}`
    );
  }

  const createBody = await createResponse.json().catch(() => null);
  const createdChatRoomId = parseCreatedChatRoomId(createBody);
  if (!createdChatRoomId) {
    throw new BandRelayError("Band room creation did not return a room id.");
  }

  const participantIds = collectParticipantIds(config);
  for (const participantId of participantIds) {
    await addParticipantToRoom(createdChatRoomId, participantId, ownerApiKey);
  }

  return createdChatRoomId;
}

export async function ensureBandChatRoomForReview(reviewId: string): Promise<string> {
  const existing = reviewRoomById.get(reviewId);
  if (existing) {
    return existing;
  }

  const config = getRelayConfig();
  if (!shouldAutoCreateRoom()) {
    if (!config.chatRoomId) {
      throw new BandRelayError(
        "Band relay configuration is incomplete. Set BAND_CHAT_ROOM_ID or enable CAB_AUTO_CREATE_ROOM=true."
      );
    }

    reviewRoomById.set(reviewId, config.chatRoomId);
    return config.chatRoomId;
  }

  const created = await createBandChatRoom(reviewId, config);
  reviewRoomById.set(reviewId, created);
  return created;
}

export function bindBandChatRoomToReview(reviewId: string, chatRoomId: string): void {
  if (!reviewId || !chatRoomId) {
    return;
  }

  reviewRoomById.set(reviewId, chatRoomId);
}

export function getBandChatRoomForReview(reviewId: string): string | undefined {
  if (!reviewId) {
    return undefined;
  }

  return reviewRoomById.get(reviewId);
}

function getAgentRouting(agent: AgentName, config: RelayConfig): AgentRouting {
  switch (agent) {
    case "Risk Analyst":
      return config.risk;
    case "Impact Analyst":
      return config.impact;
    case "Recovery Analyst":
      return config.recovery;
    case "Red Team Analyst":
      return config.redTeam;
    case "Policy Engine":
      return config.policy;
    case "Orchestrator":
    case "System":
      return config.coordinator;
    default:
      return config.coordinator;
  }
}

function resolveSenderAndRecipient(
  message: Omit<AgentMessage, "via" | "timestamp">,
  config: RelayConfig
): { senderApiKey?: string; recipient: AgentRouting } {
  const isSystemKickoff = message.from === "System" && message.to === "Orchestrator";
  if (isSystemKickoff) {
    return {
      // System kickoff must use an agent-auth key. Prefer a dedicated kickoff
      // sender if configured, then trigger key. Coordinator remains last resort
      // because coordinator->coordinator mention may fail with cannot_mention_self.
      senderApiKey:
        process.env.CAB_KICKOFF_AGENT_API_KEY
        ?? config.triggerAgentApiKey
        ?? config.coordinator.apiKey,
      recipient: config.coordinator,
    };
  }

  const sender = getAgentRouting(message.from, config);
  const to = getAgentRouting(message.to, config);

  let recipient = to.id ? to : config.coordinator;
  if (sender.id && recipient.id && sender.id === recipient.id) {
    const fallbackRecipient =
      config.coordinator.id && config.coordinator.id !== sender.id
        ? config.coordinator
        : config.risk.id && config.risk.id !== sender.id
          ? config.risk
          : undefined;

    if (fallbackRecipient) {
      recipient = fallbackRecipient;
    }
  }

  return {
    senderApiKey: sender.apiKey ?? config.triggerAgentApiKey,
    recipient,
  };
}

function isDeliveredToTarget(
  responseBody: BandSendMessageResponse,
  targetId: string,
  targetHandle?: string
): boolean {
  if (!responseBody.data?.success) {
    return false;
  }

  const recipients = responseBody.data.recipients ?? [];
  return recipients.some(
    (recipient) =>
      recipient.id === targetId ||
      (targetHandle && recipient.handle === targetHandle)
  );
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isRoomDeletedValidationError(status: number, bodyText: string): boolean {
  if (status !== 422) {
    return false;
  }

  const normalized = bodyText.toLowerCase();
  return normalized.includes("room is deleted") || normalized.includes("chat_room_id");
}

function getMessageText(raw: BandRawMessage): string {
  return raw.content ?? raw.message?.content ?? "";
}

function resolveReadApiKeys(config: RelayConfig): string[] {
  const keys = [
    config.statusAgentApiKey,
    config.userApiKey,
    config.coordinator.apiKey,
    config.triggerAgentApiKey,
  ].filter((value): value is string => Boolean(value));

  return [...new Set(keys)];
}

async function fetchBandMessagesWithReadKeys(
  chatRoomId: string,
  readApiKeys: string[]
): Promise<BandRawMessage[]> {
  let lastError: string | null = null;
  const aggregate: BandRawMessage[] = [];

  for (const apiKey of readApiKeys) {
    const collected: BandRawMessage[] = [];

    // Prefer processed history because unread inbox may be empty once websocket agents consume messages.
    let response = await bandFetch(
      `https://app.band.ai/api/v1/agent/chats/${chatRoomId}/messages?status=processed&page=1`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": apiKey,
        },
        cache: "no-store",
      }
    );

    if (response.ok) {
      const body = (await response.json().catch(() => null)) as BandListMessagesResponse | null;
      // Band API returns { "data": [...messages], "metadata": {...} }
      // Some older endpoints may wrap as { "data": { "messages": [...] } }
      const data = body?.data;
      if (Array.isArray(data) && data.length > 0) {
        collected.push(...(data as BandRawMessage[]));
      }
      const wrapped = (data as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.messages
        ?? (data as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.items
        ?? [];
      if (wrapped.length > 0) {
        collected.push(...wrapped);
      }

      // Fallback: unread inbox endpoint for environments where status filter is unavailable.
      response = await bandFetch(
        `https://app.band.ai/api/v1/agent/chats/${chatRoomId}/messages?limit=100`,
        {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            "X-API-Key": apiKey,
          },
          cache: "no-store",
        }
      );
      if (!response.ok) {
        const errorBody = truncate(await response.text());
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          lastError = `Band status HTTP error ${response.status} ${response.statusText}: ${errorBody}`;
          continue;
        }
        throw new BandRelayError(
          `Band status HTTP error ${response.status} ${response.statusText}: ${errorBody}`
        );
      }

      const unreadBody = (await response.json().catch(() => null)) as BandListMessagesResponse | null;
      const unreadData = unreadBody?.data;
      if (Array.isArray(unreadData)) {
        collected.push(...(unreadData as BandRawMessage[]));
      } else {
        const unreadWrapped = (unreadData as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.messages
          ?? (unreadData as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.items
          ?? [];
        if (unreadWrapped.length > 0) {
          collected.push(...unreadWrapped);
        }
      }

      // Context contains full room history and is the most reliable source for verdict parsing.
      response = await bandFetch(
        `https://app.band.ai/api/v1/agent/chats/${chatRoomId}/context?page=1&page_size=200`,
        {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            "X-API-Key": apiKey,
          },
          cache: "no-store",
        }
      );
      if (response.ok) {
        const contextBody = (await response.json().catch(() => null)) as BandListMessagesResponse | null;
        const contextData = contextBody?.data;
        if (Array.isArray(contextData)) {
          collected.push(...(contextData as BandRawMessage[]));
        } else {
          const contextWrapped = (contextData as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.messages
            ?? (contextData as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.items
            ?? [];
          if (contextWrapped.length > 0) {
            collected.push(...contextWrapped);
          }
        }
      } else {
        const errorBody = truncate(await response.text());
        if (response.status !== 401 && response.status !== 403 && response.status !== 404) {
          throw new BandRelayError(
            `Band status HTTP error ${response.status} ${response.statusText}: ${errorBody}`
          );
        }
      }

      if (collected.length > 0) {
        aggregate.push(...collected);
      }
      continue;
    }

    const errorBody = truncate(await response.text());
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      lastError = `Band status HTTP error ${response.status} ${response.statusText}: ${errorBody}`;
      continue;
    }

    throw new BandRelayError(
      `Band status HTTP error ${response.status} ${response.statusText}: ${errorBody}`
    );
  }

  if (aggregate.length > 0) {
    const deduped = new Map<string, BandRawMessage>();
    for (const item of aggregate) {
      const key =
        item.id
        ?? item.message_id
        ?? `${item.createdAt ?? item.created_at ?? item.inserted_at ?? ""}|${getMessageText(item)}`;
      if (!deduped.has(key)) {
        deduped.set(key, item);
      }
    }
    return [...deduped.values()];
  }

  throw new BandRelayError(
    lastError ?? "Band status check configuration is incomplete. No usable read API key."
  );
}

function parseBandMessages(messages: BandRawMessage[]): ParsedBandMessage[] {
  return messages.map((raw) => {
    const content = getMessageText(raw);
    return {
      raw,
      content,
      parsedReviewId: parseReviewId(content),
      reviewTag: parseReviewTag(content),
    };
  });
}

function buildRelatedMessages(parsed: ParsedBandMessage[], reviewId: string): ParsedBandMessage[] {
  const relatedByReviewId = parsed.filter(
    (item) => item.content.includes(reviewId) || item.parsedReviewId === reviewId
  );

  const reviewTags = new Set(
    relatedByReviewId
      .map((item) => item.reviewTag)
      .filter((tag): tag is string => Boolean(tag))
  );

  const relatedByTag = parsed.filter(
    (item) => item.reviewTag && reviewTags.has(item.reviewTag)
  );

  const merged: ParsedBandMessage[] = [];
  const seen = new Set<BandRawMessage>();
  for (const item of [...relatedByReviewId, ...relatedByTag]) {
    if (seen.has(item.raw)) {
      continue;
    }

    seen.add(item.raw);
    merged.push(item);
  }

  return merged;
}

export async function relayAgentMessage(
  message: Omit<AgentMessage, "via" | "timestamp">,
  options: RelayOptions = {}
): Promise<BandRelayResponse> {
  const config = getRelayConfig();
  let chatRoomId = options.chatRoomId ?? config.chatRoomId;
  const reviewId = parseReviewId(message.message);

  if (!options.chatRoomId && reviewId) {
    const mappedRoom = reviewRoomById.get(reviewId);
    if (mappedRoom) {
      chatRoomId = mappedRoom;
    }
  }
  const isSystemKickoff = message.from === "System" && message.to === "Orchestrator";

  const { senderApiKey, recipient } = resolveSenderAndRecipient(message, config);
  const idempotencyKey = options.idempotencyKey ?? randomUUID();
  const maxAttempts = options.maxAttempts ?? 3;
  const debugEnabled = (process.env.CAB_DEBUG ?? "false").toLowerCase() === "true";

  if (!chatRoomId || !senderApiKey || !recipient.id) {
    throw new BandRelayError(
      "Band relay configuration is incomplete. Set BAND_CHAT_ROOM_ID and per-agent API keys/IDs."
    );
  }

  if (debugEnabled) {
    console.info("[band-relay] routing", {
      chatRoomId,
      from: message.from,
      to: message.to,
      isSystemKickoff,
      recipientId: recipient.id,
      recipientHandle: recipient.handle,
      hasSenderApiKey: Boolean(senderApiKey),
    });
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response: Response;
    try {
      const mentions = [
        {
          id: recipient.id,
          ...(recipient.handle ? { handle: recipient.handle } : {}),
          name: message.to,
        },
      ];

      response = await bandFetch(
        `https://app.band.ai/api/v1/agent/chats/${chatRoomId}/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-API-Key": senderApiKey,
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({
            message: {
              content: `[Adaptive CAB] ${message.from} -> ${message.to}: ${message.message}`,
              mentions,
            },
          }),
          cache: "no-store",
        }
      );
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      const isTimeoutOrNetwork =
        (error instanceof BandRelayError && messageText.includes("timed out"))
        || messageText.toLowerCase().includes("network");

      if (isTimeoutOrNetwork && attempt < maxAttempts) {
        await wait(attempt * 500);
        continue;
      }

      if (attempt < maxAttempts) {
        await wait(attempt * 250);
        continue;
      }

      throw new BandRelayError(
        `Band relay network error: ${messageText}`
      );
    }

    if (!response.ok) {
      const errorBody = truncate(await response.text());

      const shouldRecoverRoom =
        response.status === 404 || isRoomDeletedValidationError(response.status, errorBody);

      if (shouldRecoverRoom) {
        // The configured room may be stale/deleted; discover a usable room and retry.
        const discovered = await fetchAccessibleChatRoomIds(resolveReadApiKeys(config));
        const nextRoom = discovered.find((id) => id !== chatRoomId) ?? discovered[0];
        if (nextRoom && nextRoom !== chatRoomId) {
          if (debugEnabled) {
            console.info("[band-relay] room recover", {
              oldChatRoomId: chatRoomId,
              newChatRoomId: nextRoom,
              status: response.status,
            });
          }
          chatRoomId = nextRoom;
          if (reviewId) {
            bindBandChatRoomToReview(reviewId, chatRoomId);
          }
          if (attempt < maxAttempts) {
            await wait(attempt * 250);
            continue;
          }
        }
      }

      if (isRetryableStatus(response.status) && attempt < maxAttempts) {
        await wait(attempt * 250);
        continue;
      }

      throw new BandRelayError(
        `Band relay HTTP error ${response.status} ${response.statusText}: ${errorBody}`
      );
    }

    const responseBody =
      (await response.json().catch(() => null)) as BandSendMessageResponse | null;

    if (!responseBody || !isDeliveredToTarget(responseBody, recipient.id, recipient.handle)) {
      throw new BandRelayError("Band relay did not confirm delivery to the mention target.");
    }

    if (reviewId) {
      bindBandChatRoomToReview(reviewId, chatRoomId);
    }

    return { transport: "BAND" };
  }

  throw new BandRelayError("Band relay exhausted retry attempts.");
}

function extractStartedAt(related: ParsedBandMessage[]): string | undefined {
  return related
    .map((entry) => entry.raw.createdAt ?? entry.raw.created_at ?? entry.raw.inserted_at)
    .filter((value): value is string => typeof value === "string")
    .sort()[0];
}

function parseTimestampMs(raw: BandRawMessage): number | undefined {
  const timestamp = raw.createdAt ?? raw.created_at ?? raw.inserted_at;
  if (!timestamp) {
    return undefined;
  }

  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }

  return parsed;
}

function parseKickoffReviewId(content: string): string | undefined {
  const normalized = content.trimStart();
  // Ignore kickoff text echoed inside coordinator handoff context blocks.
  if (/Kickoff Context\s*:|Collected Findings Context\s*:/i.test(normalized)) {
    return undefined;
  }

  // Real kickoff may be wrapped by sender text (e.g., "[Risk Analyst]: @[...] ...").
  // Accept only when the System->Orchestrator marker appears near the start.
  const markerMatch = normalized.match(/\[Adaptive CAB\]\s+System\s*->\s*Orchestrator\s*:/i);
  if (!markerMatch || markerMatch.index === undefined || markerMatch.index > 140) {
    return undefined;
  }

  return parseReviewId(normalized);
}

function buildReviewStatusFromMessages(
  reviewId: string,
  related: ParsedBandMessage[],
  allParsed: ParsedBandMessage[]
): BandReviewStatus | undefined {
  if (related.length === 0) {
    return undefined;
  }

  const startedAt = extractStartedAt(related);
  for (let i = related.length - 1; i >= 0; i -= 1) {
    const content = related[i].content;
    const verdict = parseVerdict(content);
    if (!verdict) {
      continue;
    }

    const riskLevel = parseRiskLevel(content);
    const timestamp =
      related[i].raw.createdAt
      ?? related[i].raw.created_at
      ?? related[i].raw.inserted_at
      ?? new Date().toISOString();

    return {
      reviewId,
      completed: true,
      startedAt,
      verdict,
      riskLevel,
      humanGate: toHumanGate(verdict),
      finding: {
        agentName: "Policy Engine",
        summary: content,
        confidence: 0.9,
        evidence: [
          "Parsed from Band room messages.",
          "Supports direct Review ID and Review-tag correlation fallback.",
        ],
      },
      message: {
        from: "Policy Engine",
        to: "System",
        message: content,
        timestamp,
      },
    };
  }

  const startedAtMs = Number.isFinite(Date.parse(startedAt ?? ""))
    ? Date.parse(startedAt as string)
    : undefined;
  if (typeof startedAtMs === "number") {
    let latestKickoffReviewId: string | undefined;
    let latestKickoffTimestampMs = -1;

    for (const parsed of allParsed) {
      const kickoffReviewId = parseKickoffReviewId(parsed.content);
      if (!kickoffReviewId) {
        continue;
      }

      const tsMs = parseTimestampMs(parsed.raw);
      if (typeof tsMs !== "number") {
        continue;
      }

      if (tsMs > latestKickoffTimestampMs) {
        latestKickoffTimestampMs = tsMs;
        latestKickoffReviewId = kickoffReviewId;
      }
    }

    if (
      latestKickoffReviewId
      && latestKickoffReviewId !== reviewId
      && latestKickoffTimestampMs >= startedAtMs
    ) {
      return {
        reviewId,
        completed: true,
        startedAt,
        verdict: "HUMAN_REVIEW_REQUIRED",
        riskLevel: "HIGH",
        humanGate: {
          required: true,
          status: "PENDING",
          reason:
            "Review superseded by a newer request in the same Band room before a Policy Engine verdict was published.",
        },
        finding: {
          agentName: "System",
          summary:
            "Marked complete with human-review fallback because this review was superseded by a newer kickoff in the shared room.",
          confidence: 1,
          evidence: [
            `Superseding Review ID: ${latestKickoffReviewId}`,
            "No binding verdict found for this review before supersession.",
          ],
        },
      };
    }
  }

  return {
    reviewId,
    completed: false,
    startedAt,
  };
}

function extractChatRoomIds(body: BandListChatsResponse | null): string[] {
  const data = body?.data;
  const rooms = Array.isArray(data)
    ? data
    : data?.chats ?? data?.items ?? [];

  return [...new Set(
    rooms
      .map((room) => room.id ?? room.chat_id ?? room.chatId)
      .filter((roomId): roomId is string => Boolean(roomId))
  )];
}

async function fetchAccessibleChatRoomIds(readApiKeys: string[]): Promise<string[]> {
  for (const apiKey of readApiKeys) {
    const response = await bandFetch(
      "https://app.band.ai/api/v1/agent/chats?page=1&page_size=100",
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": apiKey,
        },
        cache: "no-store",
      }
    );

    if (!response.ok) {
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        continue;
      }

      const errorBody = truncate(await response.text());
      throw new BandRelayError(
        `Band chat listing HTTP error ${response.status} ${response.statusText}: ${errorBody}`
      );
    }

    const body = (await response.json().catch(() => null)) as BandListChatsResponse | null;
    const roomIds = extractChatRoomIds(body);
    if (roomIds.length > 0) {
      return roomIds;
    }
  }

  return [];
}

export async function fetchBandRoomsOverview(): Promise<BandRoomsOverview> {
  const config = getRelayConfig();
  const readApiKeys = resolveReadApiKeys(config);

  if (readApiKeys.length === 0) {
    throw new BandRelayError(
      "Band room overview configuration is incomplete. Set BAND_USER_API_KEY, BAND_STATUS_AGENT_API_KEY, or coordinator API key."
    );
  }

  const roomIds = await fetchAccessibleChatRoomIds(readApiKeys);
  const primaryRoomId = config.chatRoomId;

  const rooms = roomIds.map((id) => ({
    id,
    isPrimary: Boolean(primaryRoomId && id === primaryRoomId),
    staleCandidate: Boolean(primaryRoomId && id !== primaryRoomId),
  }));

  return {
    ok: true,
    primaryRoomId,
    autoCreateRoomEnabled: shouldAutoCreateRoom(),
    roomCount: rooms.length,
    rooms,
  };
}

async function fetchReviewStatusFromRoom(
  chatRoomId: string,
  readApiKeys: string[],
  reviewId: string
): Promise<BandReviewStatus | undefined> {
  const messages = await fetchBandMessagesWithReadKeys(chatRoomId, readApiKeys);
  const parsed = parseBandMessages(messages);
  const related = buildRelatedMessages(parsed, reviewId);
  return buildReviewStatusFromMessages(reviewId, related, parsed);
}

export async function fetchBandReviewStatus(
  reviewId: string,
  preferredChatRoomId?: string
): Promise<BandReviewStatus> {
  const config = getRelayConfig();
  const readApiKeys = resolveReadApiKeys(config);

  if (readApiKeys.length === 0) {
    throw new BandRelayError(
      "Band status check configuration is incomplete. Set BAND_CHAT_ROOM_ID and coordinator API key."
    );
  }

  const seededCandidates = [
    preferredChatRoomId,
    resolveChatRoomId(config, reviewId, preferredChatRoomId),
    config.chatRoomId,
  ].filter((roomId): roomId is string => Boolean(roomId));
  const candidateRoomIds = [...new Set(seededCandidates)];

  let pendingStatus: BandReviewStatus | undefined;

  for (const chatRoomId of candidateRoomIds) {
    const status = await fetchReviewStatusFromRoom(chatRoomId, readApiKeys, reviewId);
    if (!status) {
      continue;
    }

    bindBandChatRoomToReview(reviewId, chatRoomId);
    if (status.completed) {
      return status;
    }

    pendingStatus = pendingStatus ?? status;
  }

  const discoveredRoomIds = await fetchAccessibleChatRoomIds(readApiKeys);
  for (const chatRoomId of discoveredRoomIds) {
    if (candidateRoomIds.includes(chatRoomId)) {
      continue;
    }

    const status = await fetchReviewStatusFromRoom(chatRoomId, readApiKeys, reviewId);
    if (!status) {
      continue;
    }

    bindBandChatRoomToReview(reviewId, chatRoomId);
    if (status.completed) {
      return status;
    }

    pendingStatus = pendingStatus ?? status;
  }

  if (pendingStatus) {
    return pendingStatus;
  }

  // No status found in Band; return minimal pending with explicit undefined startedAt
  // to signal that metrics should be used for age calculation
  return {
    reviewId,
    completed: false,
    startedAt: undefined,
  };
}

export async function checkBandHealth(): Promise<BandHealthStatus> {
  const config = getRelayConfig();
  const readApiKeys = resolveReadApiKeys(config);

  const specialistsConfigured = Boolean(
    config.risk.id && config.impact.id && config.recovery.id && config.redTeam.id
  );

  const status: BandHealthStatus = {
    ok: false,
    configuration: {
      chatRoomConfigured: Boolean(config.chatRoomId),
      readApiKeyConfigured: readApiKeys.length > 0,
      coordinatorConfigured: Boolean(config.coordinator.id && config.coordinator.apiKey),
      specialistsConfigured,
      policyConfigured: Boolean(config.policy.id && config.policy.apiKey),
    },
    api: {
      reachable: false,
    },
  };

  if (!config.chatRoomId || readApiKeys.length === 0) {
    return status;
  }

  let messages: BandRawMessage[] = [];
  let lastError: string | null = null;

  for (const apiKey of readApiKeys) {
    const response = await bandFetch(
      `https://app.band.ai/api/v1/agent/chats/${config.chatRoomId}/messages?limit=3`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": apiKey,
        },
        cache: "no-store",
      }
    );

    status.api.statusCode = response.status;

    if (response.ok) {
      const body = (await response.json().catch(() => null)) as BandListMessagesResponse | null;
      const data = body?.data;
      messages = Array.isArray(data)
        ? (data as BandRawMessage[])
        : ((data as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.messages
            ?? (data as { messages?: BandRawMessage[]; items?: BandRawMessage[] } | null)?.items
            ?? []);
      lastError = null;
      break;
    }

    const errorBody = truncate(await response.text());
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      lastError = `Band health HTTP error ${response.status} ${response.statusText}: ${errorBody}`;
      continue;
    }

    status.api.error = `Band health HTTP error ${response.status} ${response.statusText}: ${errorBody}`;
    return status;
  }

  if (lastError) {
    status.api.error = lastError;
    return status;
  }

  status.api.reachable = true;
  status.api.sampleMessageCount = messages.length;
  status.ok =
    status.configuration.chatRoomConfigured &&
    status.configuration.readApiKeyConfigured &&
    status.configuration.coordinatorConfigured &&
    status.configuration.specialistsConfigured &&
    status.configuration.policyConfigured &&
    status.api.reachable;

  return status;
}
