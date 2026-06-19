import { randomUUID } from "node:crypto";
import {
  AgentMessage,
  ChangeRequest,
  ReviewResult,
} from "@/lib/types/review";
import { ensureBandChatRoomForReview, getBandChatRoomForReview, relayAgentMessage } from "@/lib/band-collaboration";

const DIFF_MAX_CHARS = Number(process.env.CAB_DIFF_MAX_CHARS ?? "900");
const ENABLE_DIRECT_SPECIALIST_FALLBACK =
  (process.env.CAB_DIRECT_SPECIALIST_FALLBACK ?? "false").toLowerCase() === "true";
const ENABLE_DIRECT_POLICY_FALLBACK =
  (process.env.CAB_DIRECT_POLICY_FALLBACK ?? "false").toLowerCase() === "true";

function isLocalOllama(baseUrl: string, apiKey: string | undefined): boolean {
  return (
    (baseUrl.includes("localhost") || baseUrl.includes("127.0.0.1"))
    && (!apiKey || apiKey === "ollama")
  );
}

function isApiKeyLlm(): boolean {
  const baseUrl = process.env.LLM_BASE_URL ?? "https://api.featherless.ai/v1";
  const apiKey = process.env.LLM_API_KEY
    ?? process.env.FEATHERLESS_API_KEY
    ?? process.env.OPENAI_API_KEY;

  return Boolean(apiKey) && !isLocalOllama(baseUrl, apiKey);
}

function summarizeDiff(diff: string): string {
  const normalized = diff.trim();
  if (!isApiKeyLlm()) {
    return normalized;
  }
  if (normalized.length <= DIFF_MAX_CHARS) {
    return normalized;
  }

  const omitted = normalized.length - DIFF_MAX_CHARS;
  return `${normalized.slice(0, DIFF_MAX_CHARS)}\n\n...[truncated ${omitted} chars to reduce token usage]`;
}

async function createMessage(
  reviewId: string,
  chatRoomId: string,
  message: Omit<AgentMessage, "via" | "timestamp">
): Promise<AgentMessage> {
  const relay = await relayAgentMessage(message, {
    idempotencyKey: `${reviewId}:${message.from}:${message.to}`,
    chatRoomId,
  });

  return {
    ...message,
    via: relay.transport,
    timestamp: new Date().toISOString(),
  };
}

export async function reviewEngine(
  request: ChangeRequest
): Promise<ReviewResult> {
  const reviewId = randomUUID();
  const chatRoomId = await ensureBandChatRoomForReview(reviewId);
  const reviewTag = `CR-${reviewId.slice(0, 8).toUpperCase()}`;
  const applyApiKeyLimits = isApiKeyLlm();
  const compactDiff = summarizeDiff(request.diff);
  const debugEnabled = (process.env.CAB_DEBUG ?? "false").toLowerCase() === "true";

  const kickoffMessage = [
    `[${reviewTag}]`,
    "New change request submitted. Start full CAB workflow in this room.",
    `Review ID: ${reviewId}`,
    "Important: Include the same Review ID in every follow-up message and final verdict.",
    `Title: ${request.title}`,
    `Environment: ${request.environment}`,
    `Description: ${request.description}`,
    ...(request.githubUrl ? [`GitHub URL: ${request.githubUrl}`] : []),
    "Diff (compact):",
    compactDiff,
  ].join("\n");

  const specialistKickoffMessage = [
    `[${reviewTag}]`,
    "Direct kickoff fallback from System.",
    "Analyze this change request and post your findings in the shared room.",
    "Use the compact diff below; request more detail only if required.",
    `Review ID: ${reviewId}`,
    `Title: ${request.title}`,
    `Environment: ${request.environment}`,
    `Description: ${request.description}`,
    ...(request.githubUrl ? [`GitHub URL: ${request.githubUrl}`] : []),
    "Diff (compact):",
    compactDiff,
  ].join("\n");

  const policyKickoffMessage = [
    `[${reviewTag}]`,
    "Policy kickoff fallback from System.",
    "Track this review and issue a binding verdict when sufficient evidence is available.",
    "If specialist findings are missing after timeout, return HUMAN_REVIEW_REQUIRED.",
    `Review ID: ${reviewId}`,
    `Title: ${request.title}`,
    `Environment: ${request.environment}`,
    `Description: ${request.description}`,
    "Diff (compact):",
    compactDiff,
  ].join("\n");

  const messages: ReviewResult["messages"] = [];
  messages.push(
    await createMessage(reviewId, chatRoomId, {
      from: "System",
      to: "Orchestrator",
      message: kickoffMessage,
    })
  );
  const authoritativeChatRoomId = getBandChatRoomForReview(reviewId) ?? chatRoomId;

  if (debugEnabled) {
    console.info("[review-engine] kickoff routed", {
      reviewId,
      chatRoomId,
      from: "System",
      to: "Orchestrator",
      directSpecialistFallback: ENABLE_DIRECT_SPECIALIST_FALLBACK,
      directPolicyFallback: ENABLE_DIRECT_POLICY_FALLBACK,
      applyApiKeyLimits,
    });
  }

  // Optional fallback broadcast for environments where coordinator fan-out is unstable.
  // Keep disabled by default to enforce coordinator-master workflow.
  if (ENABLE_DIRECT_SPECIALIST_FALLBACK) {
    for (const specialist of [
      "Risk Analyst",
      "Impact Analyst",
      "Recovery Analyst",
      "Red Team Analyst",
    ] as const) {
      messages.push(
        await createMessage(reviewId, chatRoomId, {
          from: "System",
          to: specialist,
          message: specialistKickoffMessage,
        })
      );
    }
  }

  if (ENABLE_DIRECT_POLICY_FALLBACK) {
    messages.push(
      await createMessage(reviewId, chatRoomId, {
        from: "System",
        to: "Policy Engine",
        message: policyKickoffMessage,
      })
    );
  }

  return {
    reviewId,
    chatRoomId: authoritativeChatRoomId,
    riskLevel: "LOW",
    verdict: "HUMAN_REVIEW_REQUIRED",
    humanGate: {
      required: true,
      status: "PENDING",
      reason: "Band-native review is in progress. Waiting for Policy Engine verdict.",
    },
    collaborationLayer: "BAND",
    findings: [
      {
        agentName: "System",
        summary: "Band-native workflow started; final decision will be synchronized when Policy Engine posts the verdict.",
        confidence: 1,
        evidence: [
          "No local simulation is executed in strict Band-only mode.",
          `[${reviewTag}]`,
          `Review ID: ${reviewId}`,
        ],
      },
    ],
    messages,
  };
}
