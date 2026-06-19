import asyncio
import logging
import os
import random
import re
import time
from typing import Any

import httpx
import truststore
truststore.inject_into_ssl()

from dotenv import load_dotenv

from band import Agent
from band.adapters.langgraph import LangGraphAdapter
from band.config import load_agent_config
from band.core.protocols import AgentToolsProtocol
from band.core.types import PlatformMessage
from band.runtime.tools import AgentTools

from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)

TRACE_ONLY_LOGS = os.getenv("CAB_TRACE_ONLY_LOGS", "true").lower() in {"1", "true", "yes", "on"}
TRACE_MESSAGE_CHARS = int(os.getenv("CAB_TRACE_MESSAGE_CHARS") or "1200")

if TRACE_ONLY_LOGS:
    # Keep third-party runtime logs quiet; we emit focused agent traces ourselves.
    logging.getLogger("band").setLevel(logging.WARNING)
    logging.getLogger("phoenix_channels_python_client").setLevel(logging.WARNING)
    logging.getLogger("httpx").setLevel(logging.WARNING)
elif os.getenv("BAND_DEBUG", "false").lower() in {"1", "true", "yes", "on"}:
    logging.getLogger("band").setLevel(logging.DEBUG)
    logging.getLogger("phoenix_channels_python_client").setLevel(logging.DEBUG)

logger = logging.getLogger("adaptive_cab.agent_runner")

_FALLBACK_STATE_TTL_SECONDS = float(os.getenv("CAB_FALLBACK_STATE_TTL_SECONDS") or "21600")
_FALLBACK_MIN_DELAY_SECONDS = float(os.getenv("CAB_FALLBACK_MIN_DELAY_SECONDS") or "240")
_fallback_sent_at: dict[str, float] = {}
_active_review_by_room: dict[str, str] = {}

_AT_HANDLE_RE = re.compile(r"@([A-Za-z0-9][A-Za-z0-9._/-]*)")
_REVIEW_ID_RE = re.compile(
    r"Review\s*ID\s*:\s*([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"
)


def _minimal_debug_chain_enabled() -> bool:
    return os.getenv("CAB_MINIMAL_DEBUG_CHAIN", "false").lower() in {"1", "true", "yes", "on"}


def _is_new_request_message(formatted: str) -> bool:
    lowered = formatted.lower()
    return (
        "new change request submitted" in lowered
        or "system -> orchestrator" in lowered
        or "controlled retrigger" in lowered
        or "review started:" in lowered
    )


def _extract_review_id(formatted: str) -> str | None:
    match = _REVIEW_ID_RE.search(formatted)
    if not match:
        return None
    return match.group(1)


def _clear_room_fallback_state(room_id: str) -> None:
    room_marker = f":{room_id}:"
    keys = [k for k in _fallback_sent_at if room_marker in k]
    for key in keys:
        _fallback_sent_at.pop(key, None)


def _should_skip_stale_review_message(room_id: str, formatted: str) -> bool:
    review_id = _extract_review_id(formatted)
    if not review_id:
        return False

    active_review = _active_review_by_room.get(room_id)
    if active_review is None:
        _active_review_by_room[room_id] = review_id
        return False

    if review_id == active_review:
        return False

    if _is_new_request_message(formatted):
        logger.info(
            "[ACTIVE_REVIEW_SWITCH] room=%s from_review_id=%s to_review_id=%s",
            room_id,
            active_review,
            review_id,
        )
        _active_review_by_room[room_id] = review_id
        _clear_room_fallback_state(room_id)
        return False

    logger.info(
        "[STALE_REVIEW_SKIPPED] room=%s active_review_id=%s stale_review_id=%s",
        room_id,
        active_review,
        review_id,
    )
    return True


def _specialist_fallback_finding(agent_key: str, review_id: str) -> str:
    """Generate fallback finding for specialist on timeout or no-message."""
    finding_type_map = {
        "risk-analyst": "RISK",
        "impact-analyst": "IMPACT",
        "recovery-analyst": "RECOVERY",
        "red-team-analyst": "RED_TEAM",
    }
    finding_type = finding_type_map.get(agent_key, "UNKNOWN")
    return (
        f"FINDING TYPE: {finding_type}\n"
        f"Review ID: {review_id}\n"
        "Severity: HIGH\n"
        "Summary: ANALYSIS_FAILED\n"
        "Evidence:\n"
        "- Specialist timed out or failed to publish findings\n"
        "Recommendation: HUMAN_REVIEW_REQUIRED\n"
        "Unknowns: Complete analysis could not be performed\n"
        "Decision Basis: partial\n"
    )


def _specialist_best_effort_finding(agent_key: str, review_id: str) -> str:
    finding_type_map = {
        "risk-analyst": "RISK",
        "impact-analyst": "IMPACT",
        "recovery-analyst": "RECOVERY",
        "red-team-analyst": "RED_TEAM",
    }
    finding_type = finding_type_map.get(agent_key, "UNKNOWN")
    return (
        f"FINDING TYPE: {finding_type}\n"
        f"Review ID: {review_id}\n"
        "Severity: MEDIUM\n"
        "Summary: LIMITED_ANALYSIS\n"
        "Evidence:\n"
        "- Specialist did not return full analysis in time\n"
        "- Best-effort structured finding emitted to keep workflow progressing\n"
        "Recommendation: HUMAN_REVIEW_REQUIRED\n"
        "Unknowns: Detailed specialist rationale unavailable\n"
        "Decision Basis: partial\n"
    )


def _extract_received_analysts_from_text(formatted: str) -> list[str]:
    mapping = {
        "RISK": "risk-analyst",
        "IMPACT": "impact-analyst",
        "RECOVERY": "recovery-analyst",
        "RED_TEAM": "red-team-analyst",
    }
    received: list[str] = []
    for finding_type, analyst in mapping.items():
        if re.search(rf"FINDING TYPE\s*:\s*{finding_type}", formatted):
            received.append(analyst)
    return received


def _format_policy_fallback_verdict(
    review_id: str,
    fallback_reason: str,
    rationale: str,
    formatted_context: str,
) -> str:
    if _minimal_debug_chain_enabled():
        expected = ["risk-analyst"]
    else:
        expected = ["risk-analyst", "impact-analyst", "recovery-analyst", "red-team-analyst"]
    received = _extract_received_analysts_from_text(formatted_context)
    missing = [name for name in expected if name not in received]
    received_text = ", ".join(received) if received else "NONE"
    missing_text = ", ".join(missing) if missing else "NONE"

    return (
        "BINDING VERDICT\n"
        f"Review ID: {review_id}\n"
        "Verdict: HUMAN_REVIEW_REQUIRED\n"
        "Risk Level: HIGH\n"
        "Human Gate Required: YES\n"
        "Analysts Expected: risk-analyst, impact-analyst, recovery-analyst, red-team-analyst\n"
        f"Analysts Received: {received_text}\n"
        f"Analysts Missing: {missing_text}\n"
        "Decision Basis: partial\n"
        f"Fallback Reason: {fallback_reason}\n"
        "Conditions: NONE\n"
        f"Rationale: {rationale}"
    )


def _fallback_mentions() -> list[str]:
    coordinator_handle = (
        os.getenv("CAB_COORDINATOR_HANDLE")
        or os.getenv("COORDINATOR_HANDLE")
        or "yeshangarg123/cab-coordinator"
    )
    return [f"@{coordinator_handle.lstrip('@')}"]


def _coordinator_specialist_mentions() -> list[str]:
    if _minimal_debug_chain_enabled():
        handle = os.getenv("RISK_ANALYST_HANDLE") or "yeshangarg123/risk-analyst"
        return [f"@{handle.lstrip('@')}"]

    handles = [
        os.getenv("RISK_ANALYST_HANDLE") or "yeshangarg123/risk-analyst",
        os.getenv("IMPACT_ANALYST_HANDLE") or "yeshangarg123/impact-analyst",
        os.getenv("RECOVERY_ANALYST_HANDLE") or "yeshangarg123/recovery-analyst",
        os.getenv("RED_TEAM_ANALYST_HANDLE") or "yeshangarg123/red-team-analyst",
    ]
    return [f"@{h.lstrip('@')}" for h in handles]


def _coordinator_nonself_mentions() -> list[str]:
    coordinator_handle = (
        os.getenv("CAB_COORDINATOR_HANDLE")
        or os.getenv("COORDINATOR_HANDLE")
        or "yeshangarg123/cab-coordinator"
    ).lstrip("@").lower()

    specialist_mentions = _coordinator_specialist_mentions()
    filtered = [m for m in specialist_mentions if m.lstrip("@").lower() != coordinator_handle]
    if filtered:
        # Sequential fan-out: coordinator should target one specialist at a time.
        return [filtered[0]]

    # Last-resort mention target to satisfy tenants that require at least one mention.
    fallback = (os.getenv("BAND_TRIGGER_AGENT_HANDLE") or "yeshangarg123/risk-analyst").lstrip("@").lower()
    if fallback == coordinator_handle:
        fallback = "yeshangarg123/risk-analyst"
    return [f"@{fallback}"]


def _policy_mentions() -> list[str]:
    handle = os.getenv("POLICY_ENGINE_HANDLE") or "yeshangarg123/policy-engine"
    return [f"@{handle.lstrip('@')}"]


def _contains_specialist_finding(formatted: str) -> bool:
    return "FINDING TYPE:" in formatted


def _extract_finding_type(formatted: str) -> str | None:
    match = re.search(r"FINDING TYPE\s*:\s*(RISK|IMPACT|RECOVERY|RED_TEAM)", formatted)
    if not match:
        return None
    return match.group(1)


def _specialist_handle_for_key(agent_key: str) -> str:
    mapping = {
        "risk-analyst": os.getenv("RISK_ANALYST_HANDLE") or "yeshangarg123/risk-analyst",
        "impact-analyst": os.getenv("IMPACT_ANALYST_HANDLE") or "yeshangarg123/impact-analyst",
        "recovery-analyst": os.getenv("RECOVERY_ANALYST_HANDLE") or "yeshangarg123/recovery-analyst",
        "red-team-analyst": os.getenv("RED_TEAM_ANALYST_HANDLE") or "yeshangarg123/red-team-analyst",
    }
    return f"@{mapping.get(agent_key, 'yeshangarg123/risk-analyst').lstrip('@')}"


def _next_specialist_for_finding(finding_type: str) -> tuple[str, str, int] | None:
    if _minimal_debug_chain_enabled():
        return None

    sequence = {
        "RISK": ("impact-analyst", "IMPACT", 2),
        "IMPACT": ("recovery-analyst", "RECOVERY", 3),
        "RECOVERY": ("red-team-analyst", "RED_TEAM", 4),
    }
    return sequence.get(finding_type)


def _coordinator_next_handoff_message(
    review_id: str,
    step: int,
    target_analyst: str,
    target_finding_type: str,
    source_text: str,
) -> str:
    compact = " ".join(source_text.replace("\n", " ").split())
    if len(compact) > 1200:
        compact = compact[:1200]
    return (
        "COORDINATOR_HANDOFF_NEXT\n"
        f"Review ID: {review_id}\n"
        f"Step: {step}/4\n"
        f"Target Analyst: {target_analyst}\n"
        f"Instruction: Provide FINDING TYPE: {target_finding_type} using the required schema. Publish via a normal band_send_message tool call (not pseudo JSON) using content only; do not pass mentions.\n"
        f"Collected Findings Context: {compact}\n"
        "Decision Basis Target: full\n"
    )


def _coordinator_policy_handoff_message(review_id: str, source_text: str) -> str:
    compact = " ".join(source_text.replace("\n", " ").split())
    if len(compact) > 1200:
        compact = compact[:1200]
    return (
        "COORDINATOR_POLICY_HANDOFF\n"
        f"Review ID: {review_id}\n"
        "Action: Forwarding collected specialist evidence to policy engine for final verdict.\n"
        f"Collected Findings Context: {compact}\n"
        "Decision Basis Target: full\n"
    )


def _coordinator_fallback_kickoff(review_id: str) -> str:
    return (
        "COORDINATOR_FALLBACK_KICKOFF\n"
        f"Review ID: {review_id}\n"
        "Summary: Coordinator did not emit orchestration output in time; triggering sequential specialist fallback.\n"
        "Action: Mention one specialist, wait for FINDING TYPE reply, aggregate, then continue to next specialist.\n"
        "Decision Basis: partial\n"
    )


def _coordinator_initial_handoff_message(review_id: str, kickoff_text: str) -> str:
    # Keep handoff payload minimal in debug chain to avoid confusing nested context.
    if _minimal_debug_chain_enabled():
        compact = " ".join(kickoff_text.replace("\n", " ").split())
        if len(compact) > 1200:
            compact = compact[:1200]
        return (
            "COORDINATOR_HANDOFF_START\n"
            f"Review ID: {review_id}\n"
            "Step: 1/1\n"
            "Target Analyst: risk-analyst\n"
            "Instruction: Provide FINDING TYPE: RISK using the required schema and send it with a normal band_send_message tool call using content only; do not pass mentions.\n"
            f"Kickoff Context: Minimal debug chain active. Analyze this request payload: {compact}\n"
            "Decision Basis Target: full\n"
        )

    # Keep a compact kickoff context block for full-chain mode.
    compact = " ".join(kickoff_text.replace("\n", " ").split())
    if len(compact) > 700:
        compact = compact[:700]
    total_steps = "1" if _minimal_debug_chain_enabled() else "4"
    return (
        "COORDINATOR_HANDOFF_START\n"
        f"Review ID: {review_id}\n"
        f"Step: 1/{total_steps}\n"
        "Target Analyst: risk-analyst\n"
        "Instruction: Provide FINDING TYPE: RISK using the required schema. Publish via a normal band_send_message tool call using content only; do not pass mentions.\n"
        f"Kickoff Context: {compact}\n"
        "Decision Basis Target: full\n"
    )


def _terminal_verdict_fallback(review_id: str, reason: str) -> str:
    return (
        "BINDING VERDICT\n"
        f"Review ID: {review_id}\n"
        "Verdict: HUMAN_REVIEW_REQUIRED\n"
        "Risk Level: HIGH\n"
        "Human Gate Required: YES\n"
        "Analysts Expected: risk-analyst, impact-analyst, recovery-analyst, red-team-analyst\n"
        "Analysts Received: PARTIAL\n"
        "Analysts Missing: UNKNOWN\n"
        "Decision Basis: partial\n"
        f"Fallback Reason: {reason}\n"
        "Conditions: NONE\n"
        "Rationale: Repeated fallback loop detected; forcing terminal verdict to stop repeated orchestration."
    )


def _fallback_state_key(kind: str, room_id: str, review_id: str, agent_key: str | None = None) -> str:
    base = f"{kind}:{room_id}:{review_id}"
    if agent_key:
        return f"{base}:{agent_key}"
    return base


def _claim_fallback_once(kind: str, room_id: str, review_id: str, agent_key: str | None = None) -> bool:
    now = time.time()
    expired = [k for k, ts in _fallback_sent_at.items() if now - ts > _FALLBACK_STATE_TTL_SECONDS]
    for key in expired:
        _fallback_sent_at.pop(key, None)

    key = _fallback_state_key(kind, room_id, review_id, agent_key)
    if key in _fallback_sent_at:
        return False
    _fallback_sent_at[key] = now
    return True


def _is_active_review_for_room(room_id: str, review_id: str) -> bool:
    active_review = _active_review_by_room.get(room_id)
    if not active_review:
        return True
    return active_review == review_id


async def _sleep_until_fallback_gate(started_at: float, *, room_id: str, agent_key: str, message_id: str) -> None:
    """Ensure fallback is only attempted after the configured minimum delay window."""
    if _FALLBACK_MIN_DELAY_SECONDS <= 0:
        return
    elapsed = time.monotonic() - started_at
    remaining = _FALLBACK_MIN_DELAY_SECONDS - elapsed
    if remaining <= 0:
        return
    logger.info(
        "[FALLBACK_DELAY_WAIT] agent=%s room=%s message_id=%s wait_seconds=%.2f elapsed_seconds=%.2f",
        agent_key,
        room_id,
        message_id,
        remaining,
        elapsed,
    )
    await asyncio.sleep(remaining)


def _fallback_delay_remaining_seconds(started_at: float) -> float:
    if _FALLBACK_MIN_DELAY_SECONDS <= 0:
        return 0.0
    elapsed = time.monotonic() - started_at
    remaining = _FALLBACK_MIN_DELAY_SECONDS - elapsed
    return remaining if remaining > 0 else 0.0


def _sanitize_message_content_for_mentions(content: str, mentions: list[str]) -> str:
    """Strip stray @tokens not covered by mentions to satisfy Band message validation."""
    allowed_handles = {m.lstrip("@").lower() for m in mentions}

    def repl(match: re.Match[str]) -> str:
        token = match.group(1)
        if token.lower() in allowed_handles:
            return match.group(0)
        # Preserve readability while removing mention semantics.
        return token

    return _AT_HANDLE_RE.sub(repl, content)


def _extract_structured_finding_text(model_text: str, expected_review_id: str | None = None) -> str | None:
    """Extract a usable FINDING TYPE block from noisy/pseudo-tool model output."""
    if not model_text:
        return None

    text = model_text.replace("\\n", "\n").replace("\\t", "\t")
    text = text.replace("```", "").replace("`", "").strip()

    start = text.find("FINDING TYPE:")
    if start < 0:
        return None

    candidate = text[start:].strip()

    # Prefer bounded extraction through Decision Basis when present.
    bounded = re.search(
        r"(FINDING TYPE:\s*(?:RISK|IMPACT|RECOVERY|RED_TEAM)[\s\S]*?Decision Basis:\s*(?:full|partial))",
        candidate,
        re.IGNORECASE,
    )
    if bounded:
        candidate = bounded.group(1).strip()

    # Keep at most the first structured block.
    next_finding = candidate.find("\nFINDING TYPE:")
    if next_finding > 0:
        candidate = candidate[:next_finding].strip()

    review_match = _REVIEW_ID_RE.search(candidate)
    if expected_review_id and review_match and review_match.group(1) != expected_review_id:
        return None

    if "Review ID:" not in candidate:
        return None

    return candidate


def _install_send_message_retry_shim() -> None:
    """Patch AgentTools.send_message to retry 422 validation failures with sanitized content."""
    if getattr(AgentTools, "_adaptive_cab_shim_installed", False):
        return

    original_send_message = AgentTools.send_message

    async def patched_send_message(
        self: AgentTools,
        content: str,
        mentions: list[str] | list[dict[str, str]] | None = None,
    ) -> Any:
        mention_values: list[str] = []
        if mentions:
            for item in mentions:
                if isinstance(item, str):
                    mention_values.append(item)
                elif isinstance(item, dict) and isinstance(item.get("handle"), str):
                    mention_values.append(item["handle"])

        send_retries = int(os.getenv("CAB_SEND_RETRIES") or "3")
        send_base_delay = float(os.getenv("CAB_SEND_RETRY_BASE_SECONDS") or "0.6")

        active_content = content
        for attempt in range(1, max(send_retries, 1) + 1):
            try:
                result = await original_send_message(self, active_content, mentions)
                setattr(self, "_adaptive_cab_sent_message", True)
                if attempt == 1:
                    logger.info("[SEND_MESSAGE_OK] room=%s", self.room_id)
                else:
                    logger.info("[SEND_MESSAGE_OK] room=%s retry_attempt=%s", self.room_id, attempt)
                return result
            except Exception as exc:
                status_code = getattr(exc, "status_code", None)

                # Handle mention/content validation by sanitizing exactly once.
                if status_code == 422 and isinstance(active_content, str):
                    sanitized = _sanitize_message_content_for_mentions(active_content, mention_values)
                    if sanitized != active_content:
                        active_content = sanitized
                        logger.warning(
                            "[RETRY_SEND_MESSAGE] room=%s status=422 retrying with sanitized content",
                            self.room_id,
                        )
                        continue

                retryable = isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout))
                if not retryable or attempt >= max(send_retries, 1):
                    raise

                delay = send_base_delay * (2 ** (attempt - 1))
                logger.warning(
                    "[SEND_MESSAGE_RETRY] room=%s attempt=%s/%s delay_seconds=%.2f reason=%s",
                    self.room_id,
                    attempt,
                    max(send_retries, 1),
                    delay,
                    exc.__class__.__name__,
                )
                await asyncio.sleep(delay)

        raise RuntimeError("send_message retry loop exhausted")

    AgentTools.send_message = patched_send_message
    setattr(AgentTools, "_adaptive_cab_shim_installed", True)


def _install_readonly_shim() -> None:
    """Block send_message for read-only agents like status-observer."""
    if getattr(AgentTools, "_adaptive_cab_readonly_shim_installed", False):
        return

    original_send_message = AgentTools.send_message

    async def blocked_send_message(
        self: AgentTools,
        content: str,
        mentions: list[str] | list[dict[str, str]] | None = None,
    ) -> Any:
        logger.warning(
            "[READONLY_AGENT_BLOCKED] Attempted to send message from read-only observer. "
            "Observer cannot send messages—coordinator handles all communication."
        )
        # Silently return success to prevent workflow disruption, but don't send.
        return {"success": False, "reason": "read_only_agent"}

    AgentTools.send_message = blocked_send_message
    setattr(AgentTools, "_adaptive_cab_readonly_shim_installed", True)


def _is_local_ollama(base_url: str, api_key: str | None) -> bool:
    return (
        ("localhost" in base_url or "127.0.0.1" in base_url)
        and (not api_key or api_key == "ollama")
    )


def _is_api_key_llm(base_url: str, api_key: str | None) -> bool:
    return bool(api_key) and not _is_local_ollama(base_url, api_key)


def _trim_history_for_budget(history: Any) -> Any:
    llm_base_url = os.getenv("LLM_BASE_URL") or "https://api.featherless.ai/v1"
    llm_api_key = (
        os.getenv("LLM_API_KEY")
        or os.getenv("FEATHERLESS_API_KEY")
        or os.getenv("OPENAI_API_KEY")
    )
    if not _is_api_key_llm(llm_base_url, llm_api_key):
        return history

    max_messages = int(os.getenv("CAB_MAX_HISTORY_MESSAGES") or "8")
    max_chars = int(os.getenv("CAB_MAX_HISTORY_CHARS") or "600")

    if not isinstance(history, list):
        return history

    trimmed = history[-max_messages:]
    compacted: list[Any] = []
    for item in trimmed:
        if isinstance(item, tuple) and len(item) >= 2 and isinstance(item[1], str):
            compacted.append((item[0], item[1][:max_chars]))
            continue

        if isinstance(item, dict):
            copy = dict(item)
            content = copy.get("content")
            if isinstance(content, str):
                copy["content"] = content[:max_chars]
            compacted.append(copy)
            continue

        compacted.append(item)

    return compacted

def _extract_text_from_history_item(item: Any) -> str:
    if isinstance(item, tuple) and len(item) >= 2 and isinstance(item[1], str):
        return item[1]

    if hasattr(item, "content") and isinstance(getattr(item, "content"), str):
        return getattr(item, "content")

    if isinstance(item, dict):
        content = item.get("content")
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return " ".join(str(part) for part in content)

    return ""


def _filter_history_to_review(history: Any, review_id: str | None) -> Any:
    """Keep only messages for the active review, while preserving generic system context."""
    if not review_id or not isinstance(history, list):
        return history

    filtered: list[Any] = []
    for item in history:
        text = _extract_text_from_history_item(item)
        if not text:
            filtered.append(item)
            continue

        match = _REVIEW_ID_RE.search(text)
        if not match:
            filtered.append(item)
            continue

        if match.group(1) == review_id:
            filtered.append(item)

    return filtered


class ActivityLoggingAdapter(LangGraphAdapter):
    def __init__(self, *args: Any, agent_key: str, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.agent_key = agent_key
        self._last_model_text_by_room: dict[str, str] = {}

    async def _handle_stream_event(
        self,
        event: Any,
        room_id: str,
        tools: AgentToolsProtocol,
    ) -> None:
        """Capture model-output events to debug no-tool-call turns."""
        if isinstance(event, dict):
            event_type = event.get("event")
            if event_type in {"on_chat_model_end", "on_llm_end", "on_chain_end"}:
                data = event.get("data") if isinstance(event.get("data"), dict) else {}
                output = data.get("output")
                output_preview = ""
                extracted_content = ""

                # Best-effort extraction for common LangChain event output shapes.
                if isinstance(output, dict):
                    maybe_content = output.get("content")
                    if isinstance(maybe_content, str):
                        output_preview = maybe_content
                        extracted_content = maybe_content
                    elif isinstance(maybe_content, list):
                        output_preview = " ".join(str(item) for item in maybe_content)
                    else:
                        output_preview = str(output)[:500]
                elif hasattr(output, "content") and isinstance(getattr(output, "content"), str):
                    extracted_content = getattr(output, "content")
                    output_preview = extracted_content
                elif output is not None:
                    output_preview = str(output)[:500]

                # Persist latest plain-text model output for no-tool-call recovery.
                if extracted_content.strip():
                    self._last_model_text_by_room[room_id] = extracted_content.strip()

                logger.info(
                    "[STREAM_MODEL_OUTPUT] agent=%s room=%s event=%s has_output=%s preview=%s",
                    self.agent_key,
                    room_id,
                    event_type,
                    bool(output_preview),
                    output_preview.replace("\n", " ")[:240],
                )

        await super()._handle_stream_event(event, room_id, tools)

    async def on_message(
        self,
        msg: PlatformMessage,
        tools: AgentToolsProtocol,
        history: Any,
        participants_msg: str | None,
        contacts_msg: str | None,
        *,
        is_session_bootstrap: bool,
        room_id: str,
    ) -> None:
        formatted = msg.format_for_llm()
        preview = formatted.replace("\n", " ")[:180]
        logger.info(
            "[ASKED] room=%s message_id=%s bootstrap=%s preview=%s",
            room_id,
            msg.id,
            is_session_bootstrap,
            preview,
        )
        logger.info(
            "[AGENT_INPUT] agent=%s room=%s message_id=%s review_id=%s content=%s",
            self.agent_key,
            room_id,
            msg.id,
            _extract_review_id(formatted) or "unknown",
            formatted[:TRACE_MESSAGE_CHARS].replace("\n", " | "),
        )

        if _should_skip_stale_review_message(room_id, formatted):
            logger.info(
                "[DONE] room=%s message_id=%s stale_review_skip=true agent=%s",
                room_id,
                msg.id,
                self.agent_key,
            )
            logger.info(
                "[AGENT_ACTION] agent=%s room=%s message_id=%s action=skip_stale_review",
                self.agent_key,
                room_id,
                msg.id,
            )
            return

        # CRITICAL: Coordinator should skip processing POLICY VERDICTS only
        # Specialist findings must be collected and forwarded to policy engine
        if self.agent_key == "cab-coordinator":
            if "BINDING VERDICT" in formatted:
                logger.info(
                    "[SKIP_POLICY_VERDICT] coordinator skipping policy verdict message_id=%s",
                    msg.id,
                )
                logger.info(
                    "[AGENT_ACTION] agent=%s room=%s message_id=%s action=skip_policy_verdict",
                    self.agent_key,
                    room_id,
                    msg.id,
                )
                return

        try:
            logger.info("[WORKING] room=%s message_id=%s", room_id, msg.id)
            current_review_id = _extract_review_id(formatted)
            slim_history = _trim_history_for_budget(history)
            slim_history = _filter_history_to_review(slim_history, current_review_id)
            setattr(tools, "_adaptive_cab_sent_message", False)
            debug_enabled = os.getenv("CAB_DEBUG", "false").lower() in {"1", "true", "yes", "on"}
            if debug_enabled and slim_history:
                logger.info(
                    "[DEBUG_CONTEXT_HISTORY] agent=%s room=%s history_items=%d",
                    self.agent_key,
                    room_id,
                    len(slim_history) if isinstance(slim_history, list) else 0,
                )
            task_timeout_seconds = float(os.getenv("CAB_AGENT_TASK_TIMEOUT_SECONDS") or "240")
            if task_timeout_seconds > 0:
                # Fallback should not trigger before the minimum delay gate.
                task_timeout_seconds = max(task_timeout_seconds, _FALLBACK_MIN_DELAY_SECONDS)
                if self.agent_key == "cab-coordinator":
                    task_timeout_seconds = max(task_timeout_seconds, 70.0)
                elif self.agent_key in {
                    "risk-analyst",
                    "impact-analyst",
                    "recovery-analyst",
                    "red-team-analyst",
                }:
                    task_timeout_seconds = max(task_timeout_seconds, 90.0)
            started_at = time.monotonic()
            try:
                if task_timeout_seconds <= 0:
                    await super().on_message(
                        msg,
                        tools,
                        slim_history,
                        participants_msg,
                        contacts_msg,
                        is_session_bootstrap=is_session_bootstrap,
                        room_id=room_id,
                    )
                else:
                    await asyncio.wait_for(
                        super().on_message(
                            msg,
                            tools,
                            slim_history,
                            participants_msg,
                            contacts_msg,
                            is_session_bootstrap=is_session_bootstrap,
                            room_id=room_id,
                        ),
                        timeout=task_timeout_seconds,
                    )
            except asyncio.TimeoutError:
                logger.warning(
                    "[AGENT_TIMEOUT] agent=%s room=%s message_id=%s timeout_seconds=%s",
                    self.agent_key,
                    room_id,
                    msg.id,
                    task_timeout_seconds,
                )
                if self.agent_key == "policy-engine":
                    formatted = msg.format_for_llm()
                    match = _REVIEW_ID_RE.search(formatted)
                    review_id = match.group(1) if match else "unknown"
                    if not _is_active_review_for_room(room_id, review_id):
                        logger.info(
                            "[POLICY_FALLBACK_SKIPPED_STALE] room=%s message_id=%s review_id=%s active_review_id=%s",
                            room_id,
                            msg.id,
                            review_id,
                            _active_review_by_room.get(room_id, "unknown"),
                        )
                        logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                        return
                    fallback_verdict = _format_policy_fallback_verdict(
                        review_id,
                        "policy-timeout-before-verdict",
                        "Policy Engine timed out before publishing a verdict; manual review is required.",
                        formatted,
                    )
                    try:
                        await tools.send_message(fallback_verdict, mentions=_fallback_mentions())
                        logger.warning(
                            "[POLICY_FALLBACK_SENT] room=%s message_id=%s review_id=%s cause=timeout",
                            room_id,
                            msg.id,
                            review_id,
                        )
                    except Exception:
                        logger.exception(
                            "[POLICY_FALLBACK_FAILED] room=%s message_id=%s review_id=%s cause=timeout",
                            room_id,
                            msg.id,
                            review_id,
                        )
                elif self.agent_key in {
                    "risk-analyst",
                    "impact-analyst",
                    "recovery-analyst",
                    "red-team-analyst",
                }:
                    logger.warning(
                        "[NO_FINDING_SENT] agent=%s room=%s message_id=%s cause=timeout",
                        self.agent_key,
                        room_id,
                        msg.id,
                    )
                    formatted = msg.format_for_llm()
                    match = _REVIEW_ID_RE.search(formatted)
                    review_id = match.group(1) if match else "unknown"
                    if not _is_active_review_for_room(room_id, review_id):
                        logger.info(
                            "[SPECIALIST_FALLBACK_SKIPPED_STALE] agent=%s room=%s message_id=%s review_id=%s active_review_id=%s",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                            _active_review_by_room.get(room_id, "unknown"),
                        )
                        logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                        return
                    if not _claim_fallback_once("specialist-timeout", room_id, review_id, self.agent_key):
                        logger.info(
                            "[SPECIALIST_FALLBACK_SKIPPED_DUPLICATE] agent=%s room=%s message_id=%s review_id=%s",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                        )
                        logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                        return
                    fallback_finding = _specialist_best_effort_finding(self.agent_key, review_id)
                    try:
                        await tools.send_message(fallback_finding, mentions=_fallback_mentions())
                        logger.warning(
                            "[SPECIALIST_FALLBACK_SENT] agent=%s room=%s message_id=%s review_id=%s cause=timeout_best_effort",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                        )
                    except Exception:
                        logger.exception(
                            "[SPECIALIST_FALLBACK_FAILED] agent=%s room=%s message_id=%s review_id=%s cause=timeout",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                        )
                elif self.agent_key == "cab-coordinator":
                    formatted = msg.format_for_llm()
                    match = _REVIEW_ID_RE.search(formatted)
                    review_id = match.group(1) if match else "unknown"
                    if not _is_active_review_for_room(room_id, review_id):
                        logger.info(
                            "[COORDINATOR_FALLBACK_SKIPPED_STALE] room=%s message_id=%s review_id=%s active_review_id=%s cause=timeout",
                            room_id,
                            msg.id,
                            review_id,
                            _active_review_by_room.get(room_id, "unknown"),
                        )
                        logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                        return
                    if "COORDINATOR_FALLBACK_KICKOFF" in formatted:
                        logger.info(
                            "[COORDINATOR_FALLBACK_SKIPPED_SELF] room=%s message_id=%s review_id=%s cause=already_fallback_message",
                            room_id,
                            msg.id,
                            review_id,
                        )
                        logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                        return
                    try:
                        if _is_new_request_message(formatted) and _claim_fallback_once(
                            "coordinator-initial-handoff-timeout",
                            room_id,
                            review_id,
                        ):
                            await tools.send_message(
                                _coordinator_initial_handoff_message(review_id, formatted),
                                mentions=_coordinator_nonself_mentions(),
                            )
                            logger.warning(
                                "[COORDINATOR_INITIAL_HANDOFF_SENT] room=%s message_id=%s review_id=%s cause=timeout_no_output",
                                room_id,
                                msg.id,
                                review_id,
                            )
                            logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                            return
                        if _contains_specialist_finding(formatted):
                            finding_type = _extract_finding_type(formatted)
                            next_step = _next_specialist_for_finding(finding_type or "") if finding_type else None
                            if next_step:
                                next_agent_key, next_finding_type, step = next_step
                                once_key = f"coordinator-next-timeout:{finding_type}:{step}"
                                if _claim_fallback_once(once_key, room_id, review_id):
                                    await tools.send_message(
                                        _coordinator_next_handoff_message(
                                            review_id,
                                            step,
                                            next_agent_key,
                                            next_finding_type,
                                            formatted,
                                        ),
                                        mentions=[_specialist_handle_for_key(next_agent_key)],
                                    )
                                    logger.warning(
                                        "[COORDINATOR_NEXT_HANDOFF_SENT] room=%s message_id=%s review_id=%s next_agent=%s cause=timeout_with_finding",
                                        room_id,
                                        msg.id,
                                        review_id,
                                        next_agent_key,
                                    )
                                else:
                                    logger.info(
                                        "[COORDINATOR_NEXT_HANDOFF_SKIPPED_DUPLICATE] room=%s message_id=%s review_id=%s finding_type=%s",
                                        room_id,
                                        msg.id,
                                        review_id,
                                        finding_type,
                                    )
                            else:
                                await tools.send_message(
                                    _coordinator_policy_handoff_message(review_id, formatted),
                                    mentions=_policy_mentions(),
                                )
                                logger.warning(
                                    "[COORDINATOR_POLICY_HANDOFF_SENT] room=%s message_id=%s review_id=%s cause=timeout_with_finding",
                                    room_id,
                                    msg.id,
                                    review_id,
                                )
                            logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                            return
                        if _claim_fallback_once("coordinator-timeout", room_id, review_id):
                            await tools.send_message(
                                _coordinator_fallback_kickoff(review_id),
                                mentions=_coordinator_nonself_mentions(),
                            )
                            logger.warning(
                                "[COORDINATOR_FALLBACK_SENT] room=%s message_id=%s review_id=%s cause=timeout",
                                room_id,
                                msg.id,
                                review_id,
                            )
                        else:
                            await tools.send_message(
                                _terminal_verdict_fallback(review_id, "coordinator-timeout-repeat"),
                                mentions=_coordinator_nonself_mentions(),
                            )
                            logger.warning(
                                "[COORDINATOR_TERMINAL_VERDICT_SENT] room=%s message_id=%s review_id=%s cause=timeout_repeat",
                                room_id,
                                msg.id,
                                review_id,
                            )
                    except Exception:
                        logger.exception(
                            "[COORDINATOR_FALLBACK_FAILED] room=%s message_id=%s review_id=%s cause=timeout",
                            room_id,
                            msg.id,
                            review_id,
                        )
                logger.info("[DONE] room=%s message_id=%s timeout_fallback=true", room_id, msg.id)
                return

            sent_message = bool(getattr(tools, "_adaptive_cab_sent_message", False))
            if sent_message:
                logger.info(
                    "[AGENT_ACTION] agent=%s room=%s message_id=%s action=emit_message path=normal",
                    self.agent_key,
                    room_id,
                    msg.id,
                )
            if not sent_message and self.agent_key == "policy-engine":
                formatted = msg.format_for_llm()
                match = _REVIEW_ID_RE.search(formatted)
                review_id = match.group(1) if match else "unknown"
                if not _is_active_review_for_room(room_id, review_id):
                    logger.info(
                        "[POLICY_FALLBACK_SKIPPED_STALE] room=%s message_id=%s review_id=%s active_review_id=%s",
                        room_id,
                        msg.id,
                        review_id,
                        _active_review_by_room.get(room_id, "unknown"),
                    )
                    logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                    return
                fallback_verdict = _format_policy_fallback_verdict(
                    review_id,
                    "policy-completed-without-verdict",
                    "Policy Engine completed without publishing a verdict message; manual review is required.",
                    formatted,
                )
                try:
                    remaining = _fallback_delay_remaining_seconds(started_at)
                    if remaining > 0:
                        logger.info(
                            "[FALLBACK_DELAY_DEFERRED] agent=%s room=%s message_id=%s review_id=%s wait_seconds=%.2f",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                            remaining,
                        )

                        async def _send_policy_fallback_later() -> None:
                            await asyncio.sleep(remaining)
                            if not _is_active_review_for_room(room_id, review_id):
                                logger.info(
                                    "[POLICY_FALLBACK_SKIPPED_STALE] room=%s message_id=%s review_id=%s active_review_id=%s",
                                    room_id,
                                    msg.id,
                                    review_id,
                                    _active_review_by_room.get(room_id, "unknown"),
                                )
                                return
                            try:
                                await tools.send_message(fallback_verdict, mentions=_fallback_mentions())
                                logger.warning(
                                    "[POLICY_FALLBACK_SENT] room=%s message_id=%s review_id=%s cause=deferred_no_output",
                                    room_id,
                                    msg.id,
                                    review_id,
                                )
                            except Exception:
                                logger.exception(
                                    "[POLICY_FALLBACK_FAILED] room=%s message_id=%s review_id=%s cause=deferred_no_output",
                                    room_id,
                                    msg.id,
                                    review_id,
                                )

                        asyncio.create_task(_send_policy_fallback_later())
                        logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                        return

                    await tools.send_message(fallback_verdict, mentions=_fallback_mentions())
                    logger.warning(
                        "[POLICY_FALLBACK_SENT] room=%s message_id=%s review_id=%s",
                        room_id,
                        msg.id,
                        review_id,
                    )
                except Exception:
                    logger.exception(
                        "[POLICY_FALLBACK_FAILED] room=%s message_id=%s review_id=%s",
                        room_id,
                        msg.id,
                        review_id,
                    )
            elif not sent_message and self.agent_key in {
                "risk-analyst",
                "impact-analyst",
                "recovery-analyst",
                "red-team-analyst",
            }:
                model_text = self._last_model_text_by_room.get(room_id, "").strip()
                match = _REVIEW_ID_RE.search(msg.format_for_llm())
                review_id = match.group(1) if match else "unknown"
                extracted_finding = _extract_structured_finding_text(
                    model_text,
                    expected_review_id=review_id if review_id != "unknown" else None,
                )
                if extracted_finding:
                    try:
                        await tools.send_message(extracted_finding, mentions=_fallback_mentions())
                        logger.warning(
                            "[SPECIALIST_MODEL_TEXT_RECOVERY_SENT] agent=%s room=%s message_id=%s review_id=%s",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                        )
                        logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                        return
                    except Exception:
                        logger.exception(
                            "[SPECIALIST_MODEL_TEXT_RECOVERY_FAILED] agent=%s room=%s message_id=%s review_id=%s",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                        )

                logger.warning(
                    "[NO_FINDING_SENT] agent=%s room=%s message_id=%s",
                    self.agent_key,
                    room_id,
                    msg.id,
                )
                formatted = msg.format_for_llm()
                match = _REVIEW_ID_RE.search(formatted)
                review_id = match.group(1) if match else "unknown"
                if not _is_active_review_for_room(room_id, review_id):
                    logger.info(
                        "[SPECIALIST_FALLBACK_SKIPPED_STALE] agent=%s room=%s message_id=%s review_id=%s active_review_id=%s",
                        self.agent_key,
                        room_id,
                        msg.id,
                        review_id,
                        _active_review_by_room.get(room_id, "unknown"),
                    )
                    logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                    return
                if not _claim_fallback_once("specialist-no-output", room_id, review_id, self.agent_key):
                    logger.info(
                        "[SPECIALIST_FALLBACK_SKIPPED_DUPLICATE] agent=%s room=%s message_id=%s review_id=%s cause=no_output",
                        self.agent_key,
                        room_id,
                        msg.id,
                        review_id,
                    )
                    logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                    return
                fallback_finding = _specialist_best_effort_finding(self.agent_key, review_id)
                try:
                    remaining = _fallback_delay_remaining_seconds(started_at)
                    if remaining > 0:
                        logger.info(
                            "[FALLBACK_DELAY_DEFERRED] agent=%s room=%s message_id=%s review_id=%s wait_seconds=%.2f",
                            self.agent_key,
                            room_id,
                            msg.id,
                            review_id,
                            remaining,
                        )

                        async def _send_specialist_fallback_later() -> None:
                            await asyncio.sleep(remaining)
                            if not _is_active_review_for_room(room_id, review_id):
                                logger.info(
                                    "[SPECIALIST_FALLBACK_SKIPPED_STALE] agent=%s room=%s message_id=%s review_id=%s active_review_id=%s",
                                    self.agent_key,
                                    room_id,
                                    msg.id,
                                    review_id,
                                    _active_review_by_room.get(room_id, "unknown"),
                                )
                                return
                            try:
                                await tools.send_message(fallback_finding, mentions=_fallback_mentions())
                                logger.warning(
                                    "[SPECIALIST_FALLBACK_SENT] agent=%s room=%s message_id=%s review_id=%s cause=deferred_no_output_best_effort",
                                    self.agent_key,
                                    room_id,
                                    msg.id,
                                    review_id,
                                )
                            except Exception:
                                logger.exception(
                                    "[SPECIALIST_FALLBACK_FAILED] agent=%s room=%s message_id=%s review_id=%s cause=deferred_no_output",
                                    self.agent_key,
                                    room_id,
                                    msg.id,
                                    review_id,
                                )

                        asyncio.create_task(_send_specialist_fallback_later())
                        logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                        return

                    await tools.send_message(fallback_finding, mentions=_fallback_mentions())
                    logger.warning(
                        "[SPECIALIST_FALLBACK_SENT] agent=%s room=%s message_id=%s review_id=%s cause=no_output_best_effort",
                        self.agent_key,
                        room_id,
                        msg.id,
                        review_id,
                    )
                except Exception:
                    logger.exception(
                        "[SPECIALIST_FALLBACK_FAILED] agent=%s room=%s message_id=%s review_id=%s",
                        self.agent_key,
                        room_id,
                        msg.id,
                        review_id,
                    )
            elif not sent_message and self.agent_key == "cab-coordinator":
                formatted = msg.format_for_llm()
                match = _REVIEW_ID_RE.search(formatted)
                review_id = match.group(1) if match else "unknown"
                if not _is_active_review_for_room(room_id, review_id):
                    logger.info(
                        "[COORDINATOR_FALLBACK_SKIPPED_STALE] room=%s message_id=%s review_id=%s active_review_id=%s cause=no_output",
                        room_id,
                        msg.id,
                        review_id,
                        _active_review_by_room.get(room_id, "unknown"),
                    )
                    logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                    return
                if "COORDINATOR_FALLBACK_KICKOFF" in formatted:
                    logger.info(
                        "[COORDINATOR_FALLBACK_SKIPPED_SELF] room=%s message_id=%s review_id=%s cause=already_fallback_message",
                        room_id,
                        msg.id,
                        review_id,
                    )
                    logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                    return
                try:
                    if _is_new_request_message(formatted) and _claim_fallback_once(
                        "coordinator-initial-handoff-no-output",
                        room_id,
                        review_id,
                    ):
                        await tools.send_message(
                            _coordinator_initial_handoff_message(review_id, formatted),
                            mentions=_coordinator_nonself_mentions(),
                        )
                        logger.warning(
                            "[COORDINATOR_INITIAL_HANDOFF_SENT] room=%s message_id=%s review_id=%s cause=no_output",
                            room_id,
                            msg.id,
                            review_id,
                        )
                        logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                        return
                    if _contains_specialist_finding(formatted):
                        finding_type = _extract_finding_type(formatted)
                        next_step = _next_specialist_for_finding(finding_type or "") if finding_type else None
                        if next_step:
                            next_agent_key, next_finding_type, step = next_step
                            once_key = f"coordinator-next-no-output:{finding_type}:{step}"
                            if _claim_fallback_once(once_key, room_id, review_id):
                                await tools.send_message(
                                    _coordinator_next_handoff_message(
                                        review_id,
                                        step,
                                        next_agent_key,
                                        next_finding_type,
                                        formatted,
                                    ),
                                    mentions=[_specialist_handle_for_key(next_agent_key)],
                                )
                                logger.warning(
                                    "[COORDINATOR_NEXT_HANDOFF_SENT] room=%s message_id=%s review_id=%s next_agent=%s cause=no_output_with_finding",
                                    room_id,
                                    msg.id,
                                    review_id,
                                    next_agent_key,
                                )
                            else:
                                logger.info(
                                    "[COORDINATOR_NEXT_HANDOFF_SKIPPED_DUPLICATE] room=%s message_id=%s review_id=%s finding_type=%s",
                                    room_id,
                                    msg.id,
                                    review_id,
                                    finding_type,
                                )
                        else:
                            await tools.send_message(
                                _coordinator_policy_handoff_message(review_id, formatted),
                                mentions=_policy_mentions(),
                            )
                            logger.warning(
                                "[COORDINATOR_POLICY_HANDOFF_SENT] room=%s message_id=%s review_id=%s cause=no_output_with_finding",
                                room_id,
                                msg.id,
                                review_id,
                            )
                        logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
                        return
                    if _claim_fallback_once("coordinator-no-output", room_id, review_id):
                        await tools.send_message(
                            _coordinator_fallback_kickoff(review_id),
                            mentions=_coordinator_nonself_mentions(),
                        )
                        logger.warning(
                            "[COORDINATOR_FALLBACK_SENT] room=%s message_id=%s review_id=%s cause=no_output",
                            room_id,
                            msg.id,
                            review_id,
                        )
                    else:
                        await tools.send_message(
                            _terminal_verdict_fallback(review_id, "coordinator-no-output-repeat"),
                            mentions=_coordinator_nonself_mentions(),
                        )
                        logger.warning(
                            "[COORDINATOR_TERMINAL_VERDICT_SENT] room=%s message_id=%s review_id=%s cause=no_output_repeat",
                            room_id,
                            msg.id,
                            review_id,
                        )
                except Exception:
                    logger.exception(
                        "[COORDINATOR_FALLBACK_FAILED] room=%s message_id=%s review_id=%s cause=no_output",
                        room_id,
                        msg.id,
                        review_id,
                    )

            logger.info("[DONE] room=%s message_id=%s", room_id, msg.id)
        except Exception:
            logger.exception("[FAILED] room=%s message_id=%s", room_id, msg.id)

            # Last-resort guard: if model/tool-call parsing crashes, keep workflow moving.
            try:
                formatted = msg.format_for_llm()
                review_id = _extract_review_id(formatted) or "unknown"

                if not _is_active_review_for_room(room_id, review_id):
                    logger.info(
                        "[FAILED_FALLBACK_SKIPPED_STALE] agent=%s room=%s message_id=%s review_id=%s active_review_id=%s",
                        self.agent_key,
                        room_id,
                        msg.id,
                        review_id,
                        _active_review_by_room.get(room_id, "unknown"),
                    )
                    return

                if self.agent_key == "cab-coordinator":
                    if _is_new_request_message(formatted):
                        await tools.send_message(
                            _coordinator_initial_handoff_message(review_id, formatted),
                            mentions=_coordinator_nonself_mentions(),
                        )
                        logger.warning(
                            "[COORDINATOR_INITIAL_HANDOFF_SENT] room=%s message_id=%s review_id=%s cause=exception",
                            room_id,
                            msg.id,
                            review_id,
                        )
                        return

                    if _contains_specialist_finding(formatted):
                        finding_type = _extract_finding_type(formatted)
                        next_step = _next_specialist_for_finding(finding_type or "") if finding_type else None
                        if next_step:
                            next_agent_key, next_finding_type, step = next_step
                            await tools.send_message(
                                _coordinator_next_handoff_message(
                                    review_id,
                                    step,
                                    next_agent_key,
                                    next_finding_type,
                                    formatted,
                                ),
                                mentions=[_specialist_handle_for_key(next_agent_key)],
                            )
                            logger.warning(
                                "[COORDINATOR_NEXT_HANDOFF_SENT] room=%s message_id=%s review_id=%s next_agent=%s cause=exception",
                                room_id,
                                msg.id,
                                review_id,
                                next_agent_key,
                            )
                        else:
                            await tools.send_message(
                                _coordinator_policy_handoff_message(review_id, formatted),
                                mentions=_policy_mentions(),
                            )
                            logger.warning(
                                "[COORDINATOR_POLICY_HANDOFF_SENT] room=%s message_id=%s review_id=%s cause=exception",
                                room_id,
                                msg.id,
                                review_id,
                            )
                        return

                    await tools.send_message(
                        _coordinator_fallback_kickoff(review_id),
                        mentions=_coordinator_nonself_mentions(),
                    )
                    logger.warning(
                        "[COORDINATOR_FALLBACK_SENT] room=%s message_id=%s review_id=%s cause=exception",
                        room_id,
                        msg.id,
                        review_id,
                    )
                    return

                if self.agent_key in {
                    "risk-analyst",
                    "impact-analyst",
                    "recovery-analyst",
                    "red-team-analyst",
                }:
                    await tools.send_message(
                        _specialist_best_effort_finding(self.agent_key, review_id),
                        mentions=_fallback_mentions(),
                    )
                    logger.warning(
                        "[SPECIALIST_FALLBACK_SENT] agent=%s room=%s message_id=%s review_id=%s cause=exception",
                        self.agent_key,
                        room_id,
                        msg.id,
                        review_id,
                    )
                    return

                if self.agent_key == "policy-engine":
                    await tools.send_message(
                        _format_policy_fallback_verdict(
                            review_id,
                            "policy-exception",
                            "Policy Engine failed before publishing a verdict; manual review is required.",
                            formatted,
                        ),
                        mentions=_fallback_mentions(),
                    )
                    logger.warning(
                        "[POLICY_FALLBACK_SENT] room=%s message_id=%s review_id=%s cause=exception",
                        room_id,
                        msg.id,
                        review_id,
                    )
                    return
            except Exception:
                logger.exception(
                    "[FAILED_FALLBACK_FAILED] agent=%s room=%s message_id=%s",
                    self.agent_key,
                    room_id,
                    msg.id,
                )

            raise


def _env_key_prefix(agent_key: str) -> str:
    return agent_key.upper().replace("-", "_")


def _resolve_credentials(agent_key: str) -> tuple[str, str]:
    prefix = _env_key_prefix(agent_key)

    agent_id = os.getenv(f"{prefix}_AGENT_ID")
    api_key = os.getenv(f"{prefix}_API_KEY")

    if agent_id and api_key:
        return agent_id, api_key

    return load_agent_config(agent_key)


def _build_llm() -> ChatOpenAI:
    load_dotenv()

    # Provider-agnostic settings with Featherless defaults.
    llm_base_url = os.getenv("LLM_BASE_URL") or "https://api.featherless.ai/v1"
    llm_model = os.getenv("LLM_MODEL") or "deepseek-ai/DeepSeek-V3-0324"
    llm_max_tokens = int(os.getenv("LLM_MAX_TOKENS") or "800")
    llm_temperature = float(os.getenv("LLM_TEMPERATURE") or "0")
    llm_max_retries = int(os.getenv("LLM_MAX_RETRIES") or "1")
    llm_timeout = float(os.getenv("LLM_TIMEOUT_SECONDS") or "30")
    llm_api_key = (
        os.getenv("LLM_API_KEY")
        or os.getenv("FEATHERLESS_API_KEY")
        or os.getenv("OPENAI_API_KEY")
    )

    # OpenAI-compatible local endpoints (Ollama) typically ignore auth.
    if not llm_api_key and (
        "localhost" in llm_base_url or "127.0.0.1" in llm_base_url
    ):
        llm_api_key = "ollama"

    if not llm_api_key:
        raise ValueError("Set LLM_API_KEY (or FEATHERLESS_API_KEY / OPENAI_API_KEY)")

    llm_kwargs: dict[str, Any] = {
        "model": llm_model,
        "api_key": llm_api_key,
        "base_url": llm_base_url,
    }

    # Only enforce token/concurrency limits for API-key providers (e.g., Groq).
    if _is_api_key_llm(llm_base_url, llm_api_key):
        llm_kwargs.update(
            {
                "max_tokens": llm_max_tokens,
                "temperature": llm_temperature,
                "max_retries": llm_max_retries,
                "timeout": llm_timeout,
            }
        )

    return ChatOpenAI(**llm_kwargs)


async def run_band_agent(agent_key: str, custom_section: str) -> None:
    # Ensure env vars are available for both LLM and credential resolution.
    load_dotenv()
    _install_send_message_retry_shim()
    
    # Install read-only shim for observer to prevent accidental message sends.
    if agent_key == "status-observer":
        _install_readonly_shim()
    
    llm = _build_llm()
    agent_id, api_key = _resolve_credentials(agent_key)

    adapter = ActivityLoggingAdapter(
        llm=llm,
        checkpointer=InMemorySaver(),
        custom_section=custom_section,
        agent_key=agent_key,
    )

    agent = Agent.create(
        adapter=adapter,
        agent_id=agent_id,
        api_key=api_key,
    )

    # 0 means unlimited retries to keep core conversation agents alive under Band churn.
    max_startup_retries = int(os.getenv("CAB_AGENT_STARTUP_MAX_RETRIES") or "0")
    startup_retry_delay_seconds = float(os.getenv("CAB_AGENT_STARTUP_RETRY_SECONDS") or "3")
    runtime_retry_delay_seconds = float(os.getenv("CAB_AGENT_RUNTIME_RETRY_SECONDS") or "2")
    startup_jitter_seconds = float(os.getenv("CAB_AGENT_STARTUP_JITTER_SECONDS") or "1.5")
    runtime_jitter_seconds = float(os.getenv("CAB_AGENT_RUNTIME_JITTER_SECONDS") or "1.0")

    # De-sync initial connections so all agents do not hammer Band at the same instant.
    initial_jitter = random.uniform(0.0, startup_jitter_seconds)
    logger.info(
        "[AGENT_STARTUP_JITTER] agent=%s delay_seconds=%.2f",
        agent_key,
        initial_jitter,
    )
    await asyncio.sleep(initial_jitter)

    attempt = 0
    while True:
        attempt += 1
        try:
            logger.info(
                "Starting Band agent: %s (agent_id=%s) attempt=%s",
                agent_key,
                agent_id,
                attempt,
            )
            await agent.run()
            return
        except (httpx.ConnectTimeout, httpx.ConnectError):
            retry_unlimited = max_startup_retries <= 0
            if not retry_unlimited and attempt >= max_startup_retries:
                logger.exception(
                    "[AGENT_STARTUP_FAILED] agent=%s attempt=%s/%s",
                    agent_key,
                    attempt,
                    max_startup_retries,
                )
                # Do not exit: continue retrying with runtime-restart cadence.
                retry_delay = runtime_retry_delay_seconds + random.uniform(0.0, runtime_jitter_seconds)
                logger.warning(
                    "[AGENT_STARTUP_CONTINUE] agent=%s delay_seconds=%.2f",
                    agent_key,
                    retry_delay,
                )
                await asyncio.sleep(retry_delay)
                continue
            logger.warning(
                "[AGENT_STARTUP_RETRY] agent=%s attempt=%s/%s delay_seconds=%s",
                agent_key,
                attempt,
                "unlimited" if retry_unlimited else max_startup_retries,
                startup_retry_delay_seconds,
            )
            retry_delay = startup_retry_delay_seconds + random.uniform(0.0, startup_jitter_seconds)
            await asyncio.sleep(retry_delay)
        except Exception:
            # Keep agents alive through runtime transport churn instead of exiting silently.
            retry_delay = runtime_retry_delay_seconds + random.uniform(0.0, runtime_jitter_seconds)
            logger.exception(
                "[AGENT_RUNTIME_RESTART] agent=%s attempt=%s delay_seconds=%.2f",
                agent_key,
                attempt,
                retry_delay,
            )
            await asyncio.sleep(retry_delay)


def launch(agent_key: str, custom_section: str) -> None:
    asyncio.run(run_band_agent(agent_key, custom_section))
