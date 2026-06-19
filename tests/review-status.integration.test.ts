import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

import { POST as submitReview } from "../app/api/review/route";
import { GET as getReviewStatus } from "../app/api/review/status/[reviewId]/route";

function setBandEnv() {
  process.env.BAND_CHAT_ROOM_ID = "room-123";
  process.env.BAND_TRIGGER_AGENT_API_KEY = "key-trigger";

  process.env.CAB_COORDINATOR_AGENT_ID = "agent-coordinator";
  process.env.CAB_COORDINATOR_API_KEY = "key-coordinator";
  process.env.CAB_COORDINATOR_HANDLE = "cab_coordinator";

  process.env.RISK_ANALYST_AGENT_ID = "agent-risk";
  process.env.RISK_ANALYST_API_KEY = "key-risk";
  process.env.RISK_ANALYST_HANDLE = "risk_analyst";

  process.env.IMPACT_ANALYST_AGENT_ID = "agent-impact";
  process.env.IMPACT_ANALYST_API_KEY = "key-impact";
  process.env.IMPACT_ANALYST_HANDLE = "impact_analyst";

  process.env.RECOVERY_ANALYST_AGENT_ID = "agent-recovery";
  process.env.RECOVERY_ANALYST_API_KEY = "key-recovery";
  process.env.RECOVERY_ANALYST_HANDLE = "recovery_analyst";

  process.env.RED_TEAM_ANALYST_AGENT_ID = "agent-red-team";
  process.env.RED_TEAM_ANALYST_API_KEY = "key-red-team";
  process.env.RED_TEAM_ANALYST_HANDLE = "red_team_analyst";

  process.env.POLICY_ENGINE_AGENT_ID = "agent-policy";
  process.env.POLICY_ENGINE_API_KEY = "key-policy";
  process.env.POLICY_ENGINE_HANDLE = "policy_engine";
}

function clearBandEnv() {
  delete process.env.BAND_CHAT_ROOM_ID;
  delete process.env.BAND_TRIGGER_AGENT_API_KEY;

  delete process.env.CAB_COORDINATOR_AGENT_ID;
  delete process.env.CAB_COORDINATOR_API_KEY;
  delete process.env.CAB_COORDINATOR_HANDLE;

  delete process.env.RISK_ANALYST_AGENT_ID;
  delete process.env.RISK_ANALYST_API_KEY;
  delete process.env.RISK_ANALYST_HANDLE;

  delete process.env.IMPACT_ANALYST_AGENT_ID;
  delete process.env.IMPACT_ANALYST_API_KEY;
  delete process.env.IMPACT_ANALYST_HANDLE;

  delete process.env.RECOVERY_ANALYST_AGENT_ID;
  delete process.env.RECOVERY_ANALYST_API_KEY;
  delete process.env.RECOVERY_ANALYST_HANDLE;

  delete process.env.RED_TEAM_ANALYST_AGENT_ID;
  delete process.env.RED_TEAM_ANALYST_API_KEY;
  delete process.env.RED_TEAM_ANALYST_HANDLE;

  delete process.env.POLICY_ENGINE_AGENT_ID;
  delete process.env.POLICY_ENGINE_API_KEY;
  delete process.env.POLICY_ENGINE_HANDLE;
}

test("Review API integration: submit then status resolves completed verdict", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;
  let capturedReviewId = "";

  globalThis.fetch = (async (url, init) => {
    const urlText = String(url);
    const method = init?.method ?? "GET";

    if (method === "POST" && urlText.includes("/messages")) {
      const body = JSON.parse(String(init?.body));
      const content = String(body?.message?.content ?? "");
      const mention = body?.message?.mentions?.[0] ?? {};
      const reviewIdMatch = content.match(/Review ID:\s*([a-zA-Z0-9-]+)/i);
      if (reviewIdMatch) {
        capturedReviewId = reviewIdMatch[1];
      }

      return new Response(
        JSON.stringify({
          data: {
            success: true,
            recipients: [
              {
                id: String(mention.id ?? "agent-coordinator"),
                handle: String(mention.handle ?? "cab_coordinator"),
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (
      method === "GET"
      && (
        urlText.includes("/messages?limit=100")
        || urlText.includes("/messages?status=processed&page=1")
      )
    ) {
      return new Response(
        JSON.stringify({
          data: {
            messages: [
              {
                content: `[CR-4242] Review ID: ${capturedReviewId} kickoff started`,
                createdAt: "2026-06-17T00:00:00.000Z",
              },
              {
                content: "[CR-4242] POLICY ENGINE - BINDING VERDICT VERDICT: APPROVED_WITH_CONDITIONS RISK LEVEL: MEDIUM",
                createdAt: "2026-06-17T00:02:00.000Z",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("Unexpected request", { status: 500 });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const submitRequest = new Request("http://localhost/api/review", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: "Deploy retry update",
      description: "Increase retries and timeout budget for upstream payment service.",
      diff: "diff --git a/service.ts b/service.ts\n+ retry=3\n+ timeout=3000",
      environment: "PRODUCTION",
    }),
  }) as NextRequest;

  const submitResponse = await submitReview(submitRequest);
  assert.equal(submitResponse.status, 200);

  const submitBody = (await submitResponse.json()) as {
    reviewId: string;
    humanGate: { status: string };
  };

  assert.ok(submitBody.reviewId.length > 0);
  assert.equal(submitBody.humanGate.status, "PENDING");
  assert.equal(capturedReviewId, submitBody.reviewId);

  const statusResponse = await getReviewStatus(
    new Request(`http://localhost/api/review/status/${submitBody.reviewId}`) as NextRequest,
    {
      params: Promise.resolve({ reviewId: submitBody.reviewId }),
    }
  );

  assert.equal(statusResponse.status, 200);
  const statusBody = (await statusResponse.json()) as {
    reviewId: string;
    completed: boolean;
    verdict?: string;
    riskLevel?: string;
  };

  assert.equal(statusBody.reviewId, submitBody.reviewId);
  assert.equal(statusBody.completed, true);
  assert.equal(statusBody.verdict, "APPROVED_WITH_CONDITIONS");
  assert.equal(statusBody.riskLevel, "MEDIUM");
});

test("Review status can resolve a verdict from an explicit review room id", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (url, init) => {
    const urlText = String(url);
    const method = init?.method ?? "GET";

    if (method === "GET" && urlText.includes("/agent/chats/room-review-42/messages?status=processed&page=1")) {
      return new Response(
        JSON.stringify({
          data: {
            messages: [
              {
                content: "[CR-ROOM42] Review ID: review-room-42 kickoff started",
                createdAt: "2026-06-17T00:00:00.000Z",
              },
              {
                content: "[CR-ROOM42] POLICY ENGINE - BINDING VERDICT VERDICT: APPROVED RISK LEVEL: LOW",
                createdAt: "2026-06-17T00:02:00.000Z",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (method === "GET" && urlText.includes("/agent/chats?page=1&page_size=100")) {
      return new Response(
        JSON.stringify({
          data: [{ id: "room-review-42" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (method === "GET" && urlText.includes("/messages?limit=100")) {
      return new Response(
        JSON.stringify({ data: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("Unexpected request", { status: 500 });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const statusResponse = await getReviewStatus(
    new Request("http://localhost/api/review/status/review-room-42?chatRoomId=room-review-42") as NextRequest,
    {
      params: Promise.resolve({ reviewId: "review-room-42" }),
    }
  );

  assert.equal(statusResponse.status, 200);
  const statusBody = (await statusResponse.json()) as {
    reviewId: string;
    completed: boolean;
    verdict?: string;
    riskLevel?: string;
  };

  assert.equal(statusBody.reviewId, "review-room-42");
  assert.equal(statusBody.completed, true);
  assert.equal(statusBody.verdict, "APPROVED");
  assert.equal(statusBody.riskLevel, "LOW");
});
