"use client";

import { useEffect, useMemo, useState } from "react";
import ChangeRequestForm from "@/components/ChangeRequestForm";
import ReviewTimeline from "@/components/ReviewTimeline";
import AgentMessages from "@/components/AgentMessages";
import {
  ChangeRequest,
  ReviewResult,
} from "@/lib/types/review";

type PipelineStage =
  | "IDLE"
  | "SUBMITTING"
  | "ROUTED"
  | "AWAITING_POLICY"
  | "COMPLETED"
  | "FAILED";

interface ReviewStatusResponse {
  completed: boolean;
  verdict?: ReviewResult["verdict"];
  riskLevel?: ReviewResult["riskLevel"];
  humanGate?: ReviewResult["humanGate"];
  finding?: ReviewResult["findings"][number];
  message?: Omit<ReviewResult["messages"][number], "via">;
}

interface ReviewHealthResponse {
  ok: boolean;
  configuration?: {
    chatRoomConfigured: boolean;
    readApiKeyConfigured: boolean;
    coordinatorConfigured: boolean;
    specialistsConfigured: boolean;
    policyConfigured: boolean;
  };
  api?: {
    reachable: boolean;
    statusCode?: number;
    error?: string;
    sampleMessageCount?: number;
  };
  error?: string;
}

interface ReviewMetricsResponse {
  totals: {
    submitted: number;
    completed: number;
    pending: number;
    completionRate: number;
    medianVerdictSeconds: number | null;
    submissionErrors: number;
    statusErrors: number;
  };
  recentReviews: Array<{
    reviewId: string;
    state: "PENDING" | "COMPLETED";
    submittedAt: string;
    completedAt?: string;
    verdict?: ReviewResult["verdict"];
    verdictSeconds?: number;
  }>;
}

function stageClass(stage: PipelineStage): string {
  if (stage === "FAILED") {
    return "bg-red-100 text-red-700 border-red-300";
  }

  if (stage === "COMPLETED") {
    return "bg-green-100 text-green-700 border-green-300";
  }

  if (stage === "AWAITING_POLICY") {
    return "bg-amber-100 text-amber-700 border-amber-300";
  }

  if (stage === "ROUTED") {
    return "bg-blue-100 text-blue-700 border-blue-300";
  }

  if (stage === "SUBMITTING") {
    return "bg-slate-100 text-slate-700 border-slate-300";
  }

  return "bg-gray-100 text-gray-700 border-gray-300";
}

export default function Home() {
  const [result, setResult] = useState<ReviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusAttempts, setStatusAttempts] = useState(0);
  const [pollCycle, setPollCycle] = useState(0);
  const [health, setHealth] = useState<ReviewHealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [metrics, setMetrics] = useState<ReviewMetricsResponse | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const [stage, setStage] = useState<PipelineStage>("IDLE");

  async function loadMetrics() {
    setMetricsLoading(true);
    try {
      const response = await fetch("/api/review/metrics", {
        method: "GET",
        cache: "no-store",
      });

      if (!response.ok) {
        return;
      }

      const payload = (await response.json()) as ReviewMetricsResponse;
      setMetrics(payload);
    } finally {
      setMetricsLoading(false);
    }
  }

  async function handleSubmit(data: ChangeRequest) {
    setError(null);
    setStatusError(null);
    setStatusAttempts(0);
    setHealth(null);
    setResult(null);
    setStage("SUBMITTING");

    const res = await fetch("/api/review", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    });

    const reviewResult = await res.json();

    if (!res.ok) {
      setResult(null);
      setError(reviewResult.error ?? "Review request failed.");
      setStage("FAILED");
      return;
    }

    setResult(reviewResult);
    setStage("ROUTED");

    if (reviewResult.humanGate?.status === "PENDING") {
      setStage("AWAITING_POLICY");
    } else {
      setStage("COMPLETED");
    }
  }

  function retryStatusPolling() {
    if (!result) {
      return;
    }

    setError(null);
    setStatusError(null);
    setHealth(null);
    setStatusAttempts(0);
    setPollCycle((previous) => previous + 1);
    setStage("AWAITING_POLICY");
  }

  async function runHealthCheck() {
    setHealthLoading(true);
    try {
      const response = await fetch("/api/review/health", {
        method: "GET",
        cache: "no-store",
      });

      const payload = (await response.json()) as ReviewHealthResponse;
      setHealth(payload);
    } catch {
      setHealth({
        ok: false,
        error: "Unable to run health check. Verify the Next.js API is reachable.",
      });
    } finally {
      setHealthLoading(false);
    }
  }

  useEffect(() => {
    void loadMetrics();

    const interval = setInterval(() => {
      void loadMetrics();
    }, 10000);

    return () => {
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (!result || stage !== "AWAITING_POLICY") {
      return;
    }

    let cancelled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    const maxAttempts = 15;
    const pollMs = 4000;
    let lastFailureReason = "No final policy verdict was detected yet.";

    const poll = async () => {
      attempts += 1;
      setStatusAttempts(attempts);

      try {
        const statusUrl = new URL(`/api/review/status/${result.reviewId}`, window.location.origin);
        if (result.chatRoomId) {
          statusUrl.searchParams.set("chatRoomId", result.chatRoomId);
        }

        const response = await fetch(statusUrl.toString(), {
          method: "GET",
          cache: "no-store",
        });

        if (!response.ok) {
          lastFailureReason = `Status API responded with ${response.status}.`;
          if (attempts < maxAttempts && !cancelled) {
            timeoutHandle = setTimeout(poll, pollMs);
          } else if (!cancelled) {
            setStatusError(
              `Timed out after ${maxAttempts} attempts. ${lastFailureReason} Use retry or run health check.`
            );
            setStage("FAILED");
          }
          return;
        }

        const status = (await response.json()) as ReviewStatusResponse;
        if (cancelled) {
          return;
        }

        const parsedVerdict = status.verdict;
        if (status.completed && parsedVerdict) {
          setResult((previous) => {
            if (!previous) {
              return previous;
            }

            const nextMessages = [...previous.messages];
            if (status.message) {
              nextMessages.push({
                ...status.message,
                via: "BAND",
              });
            }

            const nextFindings = [...previous.findings];
            if (status.finding) {
              nextFindings.push(status.finding);
            }

            return {
              ...previous,
              verdict: parsedVerdict,
              riskLevel: status.riskLevel ?? previous.riskLevel,
              humanGate: status.humanGate ?? previous.humanGate,
              messages: nextMessages,
              findings: nextFindings,
            };
          });
          setStage("COMPLETED");
          setStatusError(null);
          void loadMetrics();
          return;
        }

        lastFailureReason = "No policy verdict found for this review yet.";
      } catch {
        lastFailureReason = "Polling request failed due to a network or server error.";
      }

      if (attempts < maxAttempts && !cancelled) {
        timeoutHandle = setTimeout(poll, pollMs);
      } else if (!cancelled) {
        setStatusError(
          `Timed out after ${maxAttempts} attempts. ${lastFailureReason} Use retry or run health check.`
        );
        setStage("FAILED");
      }
    };

    timeoutHandle = setTimeout(poll, pollMs);

    return () => {
      cancelled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    };
  }, [result, stage, pollCycle]);

  const stageLabel = useMemo(() => {
    if (stage === "AWAITING_POLICY") {
      return "Awaiting Policy Verdict";
    }

    if (stage === "ROUTED") {
      return "Routed To Band";
    }

    return stage;
  }, [stage]);

  return (
    <main className="min-h-screen max-w-5xl mx-auto p-8">
      <h1 className="text-4xl font-bold mb-8">
        Adaptive AI Change Advisory Board
      </h1>

      <div className="mb-4">
        <span className={`inline-flex items-center rounded border px-3 py-1 text-sm font-semibold ${stageClass(stage)}`}>
          Pipeline Status: {stageLabel}
        </span>
      </div>

      <ChangeRequestForm onSubmit={handleSubmit} />

      {error && (
        <p className="mt-4 text-red-600">{error}</p>
      )}

      {statusError && (
        <div className="mt-4 rounded border border-red-300 bg-red-50 p-4 text-sm">
          <p className="font-semibold text-red-700">Policy verdict sync timed out</p>
          <p className="mt-1 text-red-700">{statusError}</p>
          <p className="mt-2 text-red-700">Attempts: {statusAttempts}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={retryStatusPolling}
              className="rounded bg-red-600 px-3 py-1.5 text-white hover:bg-red-700"
            >
              Retry status polling
            </button>
            <button
              type="button"
              onClick={runHealthCheck}
              disabled={healthLoading}
              className="rounded border border-red-400 px-3 py-1.5 text-red-700 hover:bg-red-100 disabled:opacity-60"
            >
              {healthLoading ? "Checking health..." : "Run Band health check"}
            </button>
          </div>

          {health && (
            <div className="mt-3 rounded border border-red-200 bg-white p-3 text-red-800">
              <p>
                <strong>Health:</strong> {health.ok ? "OK" : "NOT OK"}
              </p>
              {health.configuration && (
                <p>
                  <strong>Config:</strong>{" "}
                  room={String(health.configuration.chatRoomConfigured)}, readKey={String(health.configuration.readApiKeyConfigured)}, coordinator={String(health.configuration.coordinatorConfigured)}, specialists={String(health.configuration.specialistsConfigured)}, policy={String(health.configuration.policyConfigured)}
                </p>
              )}
              {health.api && (
                <p>
                  <strong>API:</strong>{" "}
                  reachable={String(health.api.reachable)}, status={health.api.statusCode ?? "n/a"}, messages={health.api.sampleMessageCount ?? "n/a"}
                  {health.api.error ? `, error=${health.api.error}` : ""}
                </p>
              )}
              {health.error && (
                <p>
                  <strong>Error:</strong> {health.error}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <section className="mt-6 rounded border border-slate-200 bg-slate-50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">Reliability Metrics</h2>
          <button
            type="button"
            onClick={loadMetrics}
            disabled={metricsLoading}
            className="rounded border border-slate-300 bg-white px-3 py-1.5 text-sm hover:bg-slate-100 disabled:opacity-60"
          >
            {metricsLoading ? "Refreshing..." : "Refresh metrics"}
          </button>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
          <div className="rounded border border-slate-200 bg-white p-3">
            <p className="text-xs text-slate-500">Completion Rate</p>
            <p className="text-xl font-semibold">{metrics?.totals.completionRate ?? 0}%</p>
          </div>
          <div className="rounded border border-slate-200 bg-white p-3">
            <p className="text-xs text-slate-500">Median Verdict Time</p>
            <p className="text-xl font-semibold">
              {metrics?.totals.medianVerdictSeconds == null
                ? "-"
                : `${metrics.totals.medianVerdictSeconds}s`}
            </p>
          </div>
          <div className="rounded border border-slate-200 bg-white p-3">
            <p className="text-xs text-slate-500">Pending Reviews</p>
            <p className="text-xl font-semibold">{metrics?.totals.pending ?? 0}</p>
          </div>
          <div className="rounded border border-slate-200 bg-white p-3">
            <p className="text-xs text-slate-500">Completed Reviews</p>
            <p className="text-xl font-semibold">{metrics?.totals.completed ?? 0}</p>
          </div>
        </div>

        <p className="mt-3 text-xs text-slate-600">
          Submitted={metrics?.totals.submitted ?? 0}, submissionErrors={metrics?.totals.submissionErrors ?? 0}, statusErrors={metrics?.totals.statusErrors ?? 0}
        </p>

        {metrics && metrics.recentReviews.length > 0 && (
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead>
                <tr className="text-slate-500">
                  <th className="pr-4">Review ID</th>
                  <th className="pr-4">State</th>
                  <th className="pr-4">Verdict</th>
                  <th className="pr-4">Latency</th>
                </tr>
              </thead>
              <tbody>
                {metrics.recentReviews.map((entry) => (
                  <tr key={entry.reviewId} className="border-t border-slate-200">
                    <td className="pr-4 py-1 font-mono text-xs">{entry.reviewId}</td>
                    <td className="pr-4 py-1">{entry.state}</td>
                    <td className="pr-4 py-1">{entry.verdict ?? "-"}</td>
                    <td className="pr-4 py-1">
                      {typeof entry.verdictSeconds === "number" ? `${entry.verdictSeconds}s` : "-"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {result && (
        <div className="mt-8">
          <h2 className="text-2xl font-bold mb-4">
            Review Results
          </h2>

          <p>
            <strong>Risk Level:</strong> {result.riskLevel}
          </p>

          <p className="mb-4">
            <strong>Verdict:</strong> {result.verdict}
          </p>

          <p>
            <strong>Review ID:</strong> {result.reviewId}
          </p>

          <p>
            <strong>Collaboration Layer:</strong> {result.collaborationLayer}
          </p>

          <p className="mb-4">
            <strong>Human Gate:</strong>{" "}
            {result.humanGate.required
              ? `${result.humanGate.status} (${result.humanGate.reason})`
              : "NOT_REQUIRED"}
          </p>

          <ReviewTimeline findings={result.findings} />

          <h2 className="text-2xl font-bold mt-8 mb-4">
            Agent Collaboration
          </h2>

          <AgentMessages messages={result.messages} />
        </div>
      )}
    </main>
  );
}
