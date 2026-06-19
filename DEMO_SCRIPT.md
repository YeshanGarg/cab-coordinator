# Adaptive CAB Demo Script

This script is optimized for a 2-minute live judging window.

## Demo Goal

Show that Adaptive CAB can convert an ambiguous deployment request into:

1. Structured multi-agent analysis.
2. Deterministic policy verdict.
3. Visible reliability and health evidence.

## Pre-Demo Checklist

Run before judges arrive:

```bash
npm run demo:check
npm run dev:fresh
```

In separate terminals:

```bash
cd agents
uv run python band_coordinator.py
uv run python band_risk_analyst.py
uv run python band_impact_analyst.py
uv run python band_recovery_analyst.py
uv run python band_red_team_analyst.py
uv run python band_policy_engine.py
```

Open:

1. http://localhost:3000
2. http://localhost:3000/api/review/health
3. http://localhost:3000/api/review/metrics

## 2-Minute Talk Track

### 0:00 to 0:20 - Problem framing

Say:

"Most change approvals are inconsistent and hard to audit. Adaptive CAB enforces a policy-governed, multi-agent review path before production changes ship."

### 0:20 to 0:50 - Submit a risky change

In the UI, submit a production-focused request with rollback and timeout implications.

Say:

"This request enters a shared Band room where the Coordinator triggers a strict one-agent-at-a-time specialist loop before final Policy Engine decision."

Point to:

1. Pipeline status badge.
2. Review ID.
3. Initial human gate state.

### 0:50 to 1:20 - Show collaboration and verdict sync

As responses arrive, show the agent timeline.

Say:

"We require cross-functional findings first, then a binding policy verdict. The UI updates from pending to completed when policy verdict is synchronized."

Point to:

1. Risk level.
2. Verdict.
3. Human gate status.
4. Agent message trail.

### 1:20 to 1:45 - Show reliability evidence

Open metrics and health outputs.

Say:

"This is not just a chat demo. We track completion rate, median verdict latency, and API/runtime health to make operations measurable and debuggable."

Point to:

1. Completion rate.
2. Median verdict time.
3. Pending/completed counts.
4. Health response flags.

### 1:45 to 2:00 - Close

Say:

"Adaptive CAB makes approvals safer, auditable, and repeatable. The same architecture can be extended with policy packs and tenant-level governance."

## Demo Safety Fallbacks

If verdict takes too long:

1. Show timeout card.
2. Click "Run Band health check".
3. Explain that retries and diagnostics are built into the product path.

If an agent is silent:

1. Show health endpoint output.
2. Show that status endpoint and parser still protect UX from indefinite waiting.

## Q and A Ready Answers

1. Why better than one agent:
   Multi-perspective analysis plus policy finalization reduces blind spots.
2. How auditable:
   Review ID, message timeline, deterministic verdict fields, and reliability counters.
3. How productionized:
   Retries, idempotency, timeout UX, health checks, integration tests.
