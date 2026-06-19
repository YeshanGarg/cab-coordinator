import test from "node:test";
import assert from "node:assert/strict";

import {
  relayAgentMessage,
  BandRelayError,
  fetchBandReviewStatus,
  ensureBandChatRoomForReview,
} from "../lib/band-collaboration";

function setBandEnv() {
  process.env.BAND_CHAT_ROOM_ID = "room-123";
  process.env.BAND_TRIGGER_AGENT_API_KEY = "key-trigger";

  process.env.CAB_COORDINATOR_AGENT_ID = "agent-coordinator";
  process.env.CAB_COORDINATOR_API_KEY = "key-coordinator";
  process.env.CAB_COORDINATOR_HANDLE = "cab_coordinator";

  process.env.RISK_ANALYST_AGENT_ID = "agent-risk";
  process.env.RISK_ANALYST_API_KEY = "key-risk";
  process.env.RISK_ANALYST_HANDLE = "risk_analyst";

  process.env.POLICY_ENGINE_AGENT_ID = "agent-policy";
  process.env.POLICY_ENGINE_API_KEY = "key-policy";
  process.env.POLICY_ENGINE_HANDLE = "policy_engine";
}

function clearBandEnv() {
  delete process.env.CAB_AUTO_CREATE_ROOM;
  delete process.env.BAND_CHAT_ROOM_ID;
  delete process.env.BAND_TRIGGER_AGENT_API_KEY;
  delete process.env.BAND_USER_API_KEY;

  delete process.env.CAB_COORDINATOR_AGENT_ID;
  delete process.env.CAB_COORDINATOR_API_KEY;
  delete process.env.CAB_COORDINATOR_HANDLE;

  delete process.env.RISK_ANALYST_AGENT_ID;
  delete process.env.RISK_ANALYST_API_KEY;
  delete process.env.RISK_ANALYST_HANDLE;

  delete process.env.POLICY_ENGINE_AGENT_ID;
  delete process.env.POLICY_ENGINE_API_KEY;
  delete process.env.POLICY_ENGINE_HANDLE;
}

test("Band room resolve: reuses configured room when auto-create is disabled", async () => {
  setBandEnv();
  process.env.CAB_AUTO_CREATE_ROOM = "false";

  const roomId = await ensureBandChatRoomForReview("review-static-room");
  assert.equal(roomId, "room-123");

  clearBandEnv();
});

test("Band room resolve: auto-creates room and adds configured agents", async (t) => {
  setBandEnv();
  process.env.CAB_AUTO_CREATE_ROOM = "true";
  process.env.BAND_USER_API_KEY = "key-user";

  const originalFetch = globalThis.fetch;
  const participantAdds: string[] = [];
  let createCalls = 0;

  globalThis.fetch = (async (url, init) => {
    const href = String(url);
    if (href.endsWith("/api/v1/agent/chats") && init?.method === "POST") {
      createCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            id: "room-new-001",
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    }

    if (href.includes("/participants") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      participantAdds.push(body.participant.participant_id);
      return new Response(
        JSON.stringify({ data: { success: true } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("unexpected request", { status: 500 });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const first = await ensureBandChatRoomForReview("review-auto-room");
  const second = await ensureBandChatRoomForReview("review-auto-room");

  assert.equal(first, "room-new-001");
  assert.equal(second, "room-new-001");
  assert.equal(createCalls, 1);

  const uniqueParticipants = [...new Set(participantAdds)];
  for (const requiredId of ["agent-coordinator", "agent-policy", "agent-risk"]) {
    assert.equal(uniqueParticipants.includes(requiredId), true);
  }
});

test("Band relay: uses sender API key, mentions target, and sets idempotency key", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;
  let observedUrl = "";
  let observedInit: RequestInit | undefined;

  globalThis.fetch = (async (url, init) => {
    observedUrl = String(url);
    observedInit = init;

    return new Response(
      JSON.stringify({
        data: {
          success: true,
          recipients: [{ id: "agent-policy", handle: "policy_engine" }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const result = await relayAgentMessage(
    {
      from: "Risk Analyst",
      to: "Policy Engine",
      message: "Risk level HIGH.",
    },
    { idempotencyKey: "review-1:risk:policy" }
  );

  assert.equal(result.transport, "BAND");
  assert.equal(observedUrl, "https://app.band.ai/api/v1/agent/chats/room-123/messages");
  assert.equal(observedInit?.method, "POST");
  assert.equal((observedInit?.headers as Record<string, string>)["X-API-Key"], "key-risk");
  assert.equal((observedInit?.headers as Record<string, string>)["Idempotency-Key"], "review-1:risk:policy");

  const body = JSON.parse(String(observedInit?.body));
  assert.equal(body.message.mentions[0].id, "agent-policy");
  assert.equal(body.message.mentions[0].handle, "policy_engine");
});

test("Band relay: System kickoff mentions coordinator", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;
  let observedInit: RequestInit | undefined;

  globalThis.fetch = (async (_url, init) => {
    observedInit = init;

    return new Response(
      JSON.stringify({
        data: {
          success: true,
          recipients: [{ id: "agent-coordinator", handle: "cab_coordinator" }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  await relayAgentMessage({
    from: "System",
    to: "Orchestrator",
    message: "Review kickoff",
  });

  assert.equal((observedInit?.headers as Record<string, string>)["X-API-Key"], "key-trigger");
  const body = JSON.parse(String(observedInit?.body));
  assert.equal(body.message.mentions[0].id, "agent-coordinator");
  assert.equal(body.message.mentions[0].handle, "cab_coordinator");
});

test("Band relay: retries on transient HTTP failure", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;

    if (calls === 1) {
      return new Response("temporary", { status: 503, statusText: "Service Unavailable" });
    }

    return new Response(
      JSON.stringify({
        data: {
          success: true,
          recipients: [{ id: "agent-policy", handle: "policy_engine" }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const result = await relayAgentMessage({
    from: "Risk Analyst",
    to: "Policy Engine",
    message: "Retry test.",
  });

  assert.equal(result.transport, "BAND");
  assert.equal(calls, 2);
});

test("Band relay: System kickoff falls back to coordinator without trigger sender key", async (t) => {
  setBandEnv();
  delete process.env.BAND_TRIGGER_AGENT_API_KEY;

  const originalFetch = globalThis.fetch;
  let observedInit: RequestInit | undefined;
  globalThis.fetch = (async (_url, init) => {
    observedInit = init;

    return new Response(
      JSON.stringify({
        data: {
          success: true,
          recipients: [{ id: "agent-coordinator", handle: "cab_coordinator" }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const result = await relayAgentMessage({
    from: "System",
    to: "Orchestrator",
    message: "Review kickoff",
  });

  assert.equal(result.transport, "BAND");
  assert.equal((observedInit?.headers as Record<string, string>)["X-API-Key"], "key-coordinator");
});

test("Band relay: throws when delivery payload does not include target", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: {
          success: true,
          recipients: [{ id: "agent-other" }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  await assert.rejects(
    relayAgentMessage({
      from: "Risk Analyst",
      to: "Policy Engine",
      message: "Risk level HIGH.",
    }),
    (error: unknown) =>
      error instanceof BandRelayError &&
      error.message.includes("did not confirm delivery")
  );
});

test("Band status: parses completed verdict for review id", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    assert.equal(init?.method, "GET");

    return new Response(
      JSON.stringify({
        data: {
          messages: [
            {
              content: "Review ID: abc-123 Final verdict: APPROVED_WITH_CONDITIONS Risk HIGH",
              createdAt: "2026-06-17T00:00:00.000Z",
            },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const status = await fetchBandReviewStatus("abc-123");
  assert.equal(status.completed, true);
  assert.equal(status.verdict, "APPROVED_WITH_CONDITIONS");
  assert.equal(status.riskLevel, "HIGH");
});

test("Band status: falls back to CR tag correlation when verdict omits Review ID", async (t) => {
  setBandEnv();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: {
          messages: [
            {
              content: "[CR-7781] Review ID: abc-123 kickoff started",
              createdAt: "2026-06-17T00:00:00.000Z",
            },
            {
              content: "[CR-7781] POLICY ENGINE - BINDING VERDICT VERDICT: HUMAN_REVIEW_REQUIRED RISK LEVEL: HIGH",
              createdAt: "2026-06-17T00:02:00.000Z",
            },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearBandEnv();
  });

  const status = await fetchBandReviewStatus("abc-123");
  assert.equal(status.completed, true);
  assert.equal(status.verdict, "HUMAN_REVIEW_REQUIRED");
  assert.equal(status.riskLevel, "HIGH");
});
