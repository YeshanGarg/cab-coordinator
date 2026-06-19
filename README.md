# Adaptive CAB

Adaptive CAB is a Band-native Change Advisory Board workflow that turns risky deployments into auditable, policy-governed decisions.

Instead of one assistant making one recommendation, Adaptive CAB routes each change through a coordinator-led sequential review pipeline:

1. Coordinator acts as trigger agent and orchestrates scope and evidence.
2. Specialists evaluate risk, impact, recovery, and adversarial failure modes one at a time in a strict sequence.
3. Policy Engine issues a binding verdict with a human gate when required.

Built for the Band of Agents Hackathon.

## Problem

High-risk changes still fail in production because review is often:

1. Informal and inconsistent.
2. Opaque (hard to reconstruct why approval happened).
3. Non-deterministic across reviewers and shifts.

Adaptive CAB addresses this with structured orchestration, verdict contracts, and reliability diagnostics.

## Solution

For each change request, the system:

1. Accepts title, environment, description, diff, and optional repository URL.
2. Kicks off collaboration in a shared Band room.
3. Requires specialist findings and a policy verdict format.
4. Synchronizes final verdict back to the UI with polling safeguards.
5. Surfaces reliability evidence and operational health for demos and audits.

## Architecture

```mermaid
flowchart LR
  U[Change Request] --> API[/POST /api/review/]
  API --> K[Kickoff Message]
  K --> B[Shared Band Room]
  B --> C[CAB Coordinator]
  C --> RA[Risk Analyst]
  RA --> C
  C --> IA[Impact Analyst]
  IA --> C
  C --> RCA[Recovery Analyst]
  RCA --> C
  C --> RTA[Red Team Analyst]
  RTA --> C
  C --> P[Policy Engine]
  P --> B
  B --> S[/GET /api/review/status/:reviewId/]
  API --> UI[Dashboard]
  S --> UI
  H[/GET /api/review/health/] --> UI
  M[/GET /api/review/metrics/] --> UI
```

## Reliability Features

1. Idempotent relay writes for kickoff and agent handoffs.
2. Retry/backoff on transient Band failures.
3. Verdict parsing with Review ID and CR-tag correlation fallback.
4. Polling timeout UX with retry and health-check actions.
5. Reliability metrics panel showing completion rate and median verdict time.

## API Endpoints

1. `POST /api/review`: submit a change request and receive `reviewId`.
2. `GET /api/review/status/:reviewId`: sync final policy verdict.
3. `GET /api/review/health`: verify Band configuration and API reachability.
4. `GET /api/review/metrics`: view reliability counters and recent review latencies.
5. `GET /api/review/rooms`: list accessible rooms and mark stale candidates relative to configured primary room.

## Local Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env.local
```

Set values in `.env.local`, and configure Python runtime credentials in `agents/.env` and `agents/agent_config.yaml`.

Optional isolation mode:

1. Set `CAB_AUTO_CREATE_ROOM=true` to create a new Band room for each review.
2. Keep `BAND_USER_API_KEY` (or `BAND_TRIGGER_AGENT_API_KEY`) configured so the API can create rooms and add agent participants.
3. Keep `BAND_CHAT_ROOM_ID` as a fallback room if auto-creation is disabled.

Single-room recommended mode:

1. Set `CAB_AUTO_CREATE_ROOM=false`.
2. Set `BAND_CHAT_ROOM_ID` to the one shared room you want to keep.
3. Use `GET /api/review/rooms` to monitor stale-room candidates.
4. Use `npm run rooms:cleanup` (dry run) to audit removable rooms.

### 3. Start the app

```bash
npm run dev:fresh
```

Open http://localhost:3000.

### 4. Start all Band agents

```bash
cd agents
uv run python band_coordinator.py
uv run python band_risk_analyst.py
uv run python band_impact_analyst.py
uv run python band_recovery_analyst.py
uv run python band_red_team_analyst.py
uv run python band_policy_engine.py
```

### 5. Validate before demo

```bash
npm run demo:check
```

## Judge Demo Flow

Use the ready-made script in `DEMO_SCRIPT.md`.

At minimum, demonstrate:

1. Submission creates a review with pending human gate.
2. Collaboration timeline shows cross-agent reasoning.
3. Final verdict sync updates risk, verdict, and gate.
4. Health endpoint catches configuration/runtime issues.
5. Metrics panel shows reliability outcomes.

## Evidence Checklist

Run these during final verification:

```bash
npm run test:unit
npm run build
curl -s http://localhost:3000/api/review/health | cat
curl -s http://localhost:3000/api/review/metrics | cat
curl -s http://localhost:3000/api/review/rooms | cat
```

## Key Files

1. `app/page.tsx`: submission, status polling, timeout UX, metrics panel.
2. `app/api/review/route.ts`: request validation and kickoff orchestration.
3. `app/api/review/status/[reviewId]/route.ts`: verdict synchronization.
4. `app/api/review/health/route.ts`: runtime health diagnostics.
5. `app/api/review/metrics/route.ts`: reliability telemetry snapshot.
6. `lib/band-collaboration.ts`: relay logic, retries, verdict parsing.
7. `lib/reliability-metrics.ts`: in-memory reliability aggregation.
8. `tests/band-collaboration.test.ts`: relay and parser regression tests.
9. `tests/review-status.integration.test.ts`: submit-to-status integration test.

## Security

1. Keep API keys only in environment files.
2. Rotate any key ever exposed in local logs or commits.
3. Do not publish repository with active credentials.
