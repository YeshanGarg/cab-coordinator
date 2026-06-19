# Adaptive CAB Submission Blueprint

## 1) Scope Freeze (What We Are Building)

We are building a multi-agent Change Advisory Board workflow for software changes:

1. Input: PR/change request metadata + diff + target environment.
2. Coordination: Orchestrator routes work to specialist agents.
3. Specialists: Risk, Dependency, Rollback.
4. Decision: Approval agent aggregates findings and applies human-gate policy.
5. Output: Risk level, verdict, human-gate status, and full agent message timeline.

## 2) Canonical Architecture (for Pitch + Submission)

Primary runtime for demo and judging proof:

1. Frontend: Next.js UI (form + timeline + result panel).
2. Backend: Next.js API route and review engine.
3. Agent collaboration layer: Band relay webhook when configured, local simulation fallback otherwise.
4. Python Band stack: treated as extension path / remote-agent track, not the primary demo path.

## 3) What Is Already Done

1. End-to-end web flow implemented and runnable.
2. Multi-agent orchestration implemented in TypeScript.
3. Human-in-the-loop gate policy implemented.
4. Collaboration transport metadata (`BAND` vs `LOCAL_SIMULATION`) implemented.
5. Deterministic demo scenario added via one-click load.
6. Unit tests added for routing + approval logic.
7. README rewritten for architecture, demo script, and judging mapping.
8. Credential hardcoding removed from checked-in source paths.

## 4) Validation Status

Current checks:

1. `npm run lint` -> PASS
2. `npm run test:unit` -> PASS
3. `npm run build` -> PASS
4. `python3 -m compileall agents` -> PASS (syntax compile)

## 5) Pending Before Final Submission

Critical:

1. Rotate Band credentials immediately if any leaked key was previously used.
2. If repo was pushed remotely with a real key at any point, clean git history before making repo public.
3. Set real env values locally (`.env.local`) and test with actual Band relay URL/token.

Submission assets:

1. Record 2-minute demo video using deterministic scenario.
2. Prepare cover image + short and long descriptions.
3. Host app URL and verify public GitHub repo link.

Judging optimization:

1. Keep a single architecture narrative in pitch: "multi-agent CAB with auditable handoffs and human gate."
2. Emphasize agent-to-agent timeline and policy-based escalation.

## 6) What Is Extra (Do Not Expand Unless Time Remains)

1. Large UI redesign.
2. Full rewrite to make Python agents the sole runtime before submission.
3. Complex distributed deployment.
4. Adding many more agents without improving evidence quality.

## 7) 60-90 Minute Finalization Checklist

1. Configure `.env.local` with valid runtime secrets.
2. Run: `npm run lint && npm run test:unit && npm run build`.
3. Run app and capture deterministic demo walkthrough.
4. Rotate/verify keys and ensure no secrets in tracked files.
5. Complete submission form fields and upload demo assets.

## 8) Submission Story in One Sentence

Adaptive CAB is a Band-enabled multi-agent change-review workflow where specialized agents coordinate on risk, dependency impact, and rollback readiness, then enforce policy-driven human approval for high-risk production changes with a complete audit trail.
