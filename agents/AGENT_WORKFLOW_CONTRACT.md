# Adaptive CAB Agent Workflow Contract

Status: Approved (v1)
Scope: Band-native runtime in the agents workspace
Updated: 2026-06-19

## 1. Final Architecture Decisions

1. Orchestration model: Coordinator-only strict orchestration.
2. Room model: One room per review.
3. Specialist quorum: Open design with policy allowed to decide from available evidence when needed.
4. Decision basis policy: Full-first. `partial` is fallback-only when evidence is missing due to timeout/failure.
5. Specialist deadline: 60 seconds per specialist in sequence.
6. Coordinator sequential window: 240 seconds max across all specialists.
7. Policy deadline: 90 seconds.
6. Verdict fallback rule: Retry policy once, then emit `HUMAN_REVIEW_REQUIRED`.
7. Specialist output schema: Unified structured schema.
8. Policy output schema: Strict machine-parseable schema (mandatory).
9. Mention strategy: Env-driven role handles with safe fallback defaults.
10. Failure messaging: Explicit in-room failure notes required.
11. Send retry policy: 3 attempts with exponential backoff and jitter.
12. Status completion condition: Completed when explicit policy verdict is found, or timeout fallback verdict is emitted.
14. Observer mode: Optional diagnostics role, disabled by default.
15. Room retention ownership: Backend/admin plane; coordinator does not delete or clear room history.

## 2. Agent Duties

### 2.1 CAB Coordinator

- Owns only workflow progression and handoffs.
- Creates/uses per-review room context and starts review stage transitions.
- Sends specialist requests one agent at a time.
- Collects specialist responses and missing-agent state.
- Passes accumulated findings forward to the next specialist in sequence.
- Sends one consolidation package to Policy Engine.
- Publishes final completion summary after policy verdict.
- Must not assign technical risk levels itself.

### 2.2 Risk Analyst

- Evaluates operational and reliability risk.
- Focus: destructive operations, resiliency, production exposure, data integrity.
- Emits exactly one structured finding or explicit failure note.
- Must not issue final approval verdict.

### 2.3 Impact Analyst

- Evaluates blast radius and dependency impact.
- Focus: downstream contracts, affected services, cascading failures.
- Emits exactly one structured finding or explicit failure note.
- Must not issue final approval verdict.

### 2.4 Recovery Analyst

- Evaluates rollback/recoverability feasibility.
- Focus: reversibility, rollback plan, rollback duration, irreversible operations.
- Emits exactly one structured finding or explicit failure note.
- Must not issue final approval verdict.

### 2.5 Red Team Analyst

- Performs adversarial challenge analysis.
- Focus: missed edge cases, abuse/security scenarios, observability/test gaps.
- Emits exactly one structured finding or explicit failure note.
- Must not issue final approval verdict.

### 2.6 Policy Engine

- Owns final decision only.
- Consumes specialist findings and completeness metadata.
- Emits exactly one binding verdict in strict schema.
- If evidence is incomplete/ambiguous by deadline, emits `HUMAN_REVIEW_REQUIRED`.
- Must not wait indefinitely.

### 2.7 Status Observer

- Read-only diagnostics role.
- Optional component; not required for normal CAB review flow.
- Disabled by default in standard run profile.
- Provides room readability and status diagnostics when explicitly requested.
- Must not orchestrate, post findings, or issue verdicts.

## 3. End-to-End Flow

1. Submit:
   - System submits review payload and review metadata.
   - Coordinator starts workflow in per-review room.
2. Sequential specialist loop:
   - Coordinator mentions one specialist at a time.
   - Required order: Risk -> Impact -> Recovery -> Red Team.
   - Coordinator includes accumulated findings in each next specialist request.
3. Specialist analysis:
   - Specialists publish unified findings or explicit failure notes.
4. Consolidation:
   - Coordinator sends summary to Policy Engine including missing analysts.
5. Decision:
   - Policy Engine publishes strict binding verdict.
6. Status:
   - Status endpoint resolves when explicit verdict appears or timeout fallback triggers.

## 4. Deadlines and Retries

- Specialist deadline: 60s per specialist.
- Coordinator sequential collection window: up to 240s total before partial consolidation.
- Policy deadline: 90s.
- Policy fallback:
  1. Retry policy decision once if initial decision did not publish.
  2. If still missing, emit explicit fallback verdict `HUMAN_REVIEW_REQUIRED`.
- Send retries for all agents: 3 attempts with exponential backoff and jitter.
  - Suggested schedule: ~0.5s, ~1.5s, ~3.0s (+ jitter).
  - Use idempotency keys for dedupe safety.

## 5. Message Contracts

## 5.1 Global Required Fields

All agent outputs must include:

- `Review ID`
- `Agent Name`
- `Timestamp` (if available)
- `Decision Basis`: `full` or `partial`

### 5.2 Unified Specialist Finding Schema

Each specialist finding must include:

- `FINDING TYPE`: `RISK|IMPACT|RECOVERY|RED_TEAM`
- `Review ID`
- `Severity`: `LOW|MEDIUM|HIGH|CRITICAL`
- `Summary`
- `Evidence` (list)
- `Recommendation`
- `Unknowns` (list or `NONE`)

### 5.3 Policy Binding Verdict Schema (Mandatory)

Policy message must include these exact keys:

- `BINDING VERDICT`
- `Review ID`
- `Verdict`: `APPROVED|APPROVED_WITH_CONDITIONS|HUMAN_REVIEW_REQUIRED|REJECTED`
- `Risk Level`: `LOW|MEDIUM|HIGH|CRITICAL`
- `Human Gate Required`: `YES|NO`
- `Analysts Expected`
- `Analysts Received`
- `Analysts Missing`
- `Decision Basis`: `full|partial`
- `Fallback Reason`: `<text or NONE>`
- `Conditions`: `<list or NONE>`
- `Rationale`: `<text>`

## 6. Failure Handling Rules

1. Silent failure is prohibited.
2. Any analysis/decision timeout must produce an explicit in-room failure note.
3. Missing specialist findings must be listed in coordinator consolidation and policy verdict metadata.
4. If policy fallback is used, verdict must include `Decision Basis: partial` and a non-`NONE` fallback reason.

## 7. Status Semantics

- `completed = true` when:
  - explicit policy verdict is present, or
  - timeout fallback verdict has been emitted.
- `completed = false` when:
  - no explicit verdict message is available yet.
- If fallback completed due to timeout, response should include guidance that user may retry/re-evaluate when additional findings arrive.

## 8. Handle Resolution Policy

- Role mention handles must come from environment/config first.
- Fixed hardcoded handles are fallback only.
- Prompt content must not depend on a single user namespace.

## 9. Governance

- This contract is the source of truth for all agent prompts.
- Prompt updates must preserve role boundaries and schema requirements.
- Runtime behavior and prompts must be kept in sync; contract drift is a bug.
- Operational default should optimize for complete outcomes (`Decision Basis: full`) and reserve partial outcomes for safety fallback paths.

## 10. Room Operations

- Recommended runtime mode for stability: single shared room (`CAB_AUTO_CREATE_ROOM=false`) with stale-message filtering by `Review ID`.
- Room visibility endpoint: `GET /api/review/rooms`.
- Cleanup utility: `npm run rooms:cleanup` (dry run) and `npm run rooms:cleanup:apply` (best effort; depends on Band endpoint support/permissions).
