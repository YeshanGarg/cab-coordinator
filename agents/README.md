## Agents Workspace

This directory contains the primary Band-native multi-agent runtime for Adaptive CAB.

The Next.js relay path is fallback/debug only.

Workflow source of truth: `AGENT_WORKFLOW_CONTRACT.md`.
All agent prompts and runtime behavior should stay aligned with this contract.

## Quick Start (Band)

1. Install dependencies with uv.
2. Set environment variables in `agents/.env`:
	- `FEATHERLESS_API_KEY`
	- `CAB_COORDINATOR_AGENT_ID`, `CAB_COORDINATOR_API_KEY`
	- `RISK_ANALYST_AGENT_ID`, `RISK_ANALYST_API_KEY`
	- `IMPACT_ANALYST_AGENT_ID`, `IMPACT_ANALYST_API_KEY`
	- `RECOVERY_ANALYST_AGENT_ID`, `RECOVERY_ANALYST_API_KEY`
	- `RED_TEAM_ANALYST_AGENT_ID`, `RED_TEAM_ANALYST_API_KEY`
	- `POLICY_ENGINE_AGENT_ID`, `POLICY_ENGINE_API_KEY`
	- Optional observer: `STATUS_OBSERVER_AGENT_ID`, `STATUS_OBSERVER_API_KEY`

## Multi-Agent Band Runtime

Default run profile (observer disabled):

```bash
python band_coordinator.py
python band_risk_analyst.py
python band_impact_analyst.py
python band_recovery_analyst.py
python band_red_team_analyst.py
python band_policy_engine.py
```

Optional diagnostics mode (start observer only when needed):

```bash
python band_status_observer.py
```

Suggested hackathon setup:
- Keep 6 core agents running (coordinator + 4 specialists + policy).
- Enable observer only for diagnostics/troubleshooting.
- Keep all agents in one shared chat room; do not create per-review rooms.
- Status/health API can use `BAND_STATUS_AGENT_API_KEY` for isolated read traffic.

## Security

- Use `agent_config.example.yaml` as template only.
- Keep real keys out of git.
- Rotate keys if they were exposed.
