import { Verdict } from "@/lib/types/review";

type ReviewState = "PENDING" | "COMPLETED";

interface ReviewMetricEntry {
  reviewId: string;
  state: ReviewState;
  submittedAt: number;
  completedAt?: number;
  verdict?: Verdict;
}

interface ReliabilityCounters {
  submissionErrors: number;
  statusErrors: number;
}

export interface ReliabilityMetricsSnapshot {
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
    state: ReviewState;
    submittedAt: string;
    completedAt?: string;
    verdict?: Verdict;
    verdictSeconds?: number;
  }>;
}

const MAX_RECENT_REVIEWS = 100;

const metricsState: {
  entriesById: Map<string, ReviewMetricEntry>;
  order: string[];
  counters: ReliabilityCounters;
} = {
  entriesById: new Map<string, ReviewMetricEntry>(),
  order: [],
  counters: {
    submissionErrors: 0,
    statusErrors: 0,
  },
};

function clampToMax() {
  while (metricsState.order.length > MAX_RECENT_REVIEWS) {
    const evicted = metricsState.order.shift();
    if (!evicted) {
      break;
    }

    metricsState.entriesById.delete(evicted);
  }
}

function pushOrder(reviewId: string) {
  const existingIndex = metricsState.order.indexOf(reviewId);
  if (existingIndex >= 0) {
    metricsState.order.splice(existingIndex, 1);
  }

  metricsState.order.push(reviewId);
  clampToMax();
}

export function recordReviewSubmitted(reviewId: string): void {
  if (!reviewId) {
    return;
  }

  const now = Date.now();
  const existing = metricsState.entriesById.get(reviewId);
  if (existing) {
    existing.state = "PENDING";
    existing.submittedAt = now;
    existing.completedAt = undefined;
    existing.verdict = undefined;
    pushOrder(reviewId);
    return;
  }

  metricsState.entriesById.set(reviewId, {
    reviewId,
    state: "PENDING",
    submittedAt: now,
  });
  pushOrder(reviewId);
}

export function recordReviewCompleted(reviewId: string, verdict?: Verdict): void {
  if (!reviewId) {
    return;
  }

  const now = Date.now();
  const existing = metricsState.entriesById.get(reviewId);
  if (!existing) {
    metricsState.entriesById.set(reviewId, {
      reviewId,
      state: "COMPLETED",
      submittedAt: now,
      completedAt: now,
      verdict,
    });
    pushOrder(reviewId);
    return;
  }

  existing.state = "COMPLETED";
  existing.completedAt = existing.completedAt ?? now;
  existing.verdict = verdict ?? existing.verdict;
  pushOrder(reviewId);
}

export function recordSubmissionError(): void {
  metricsState.counters.submissionErrors += 1;
}

export function recordStatusError(): void {
  metricsState.counters.statusErrors += 1;
}

export function getReviewSubmissionAgeMs(reviewId: string): number | undefined {
  if (!reviewId) {
    return undefined;
  }

  const entry = metricsState.entriesById.get(reviewId);
  if (!entry) {
    return undefined;
  }

  return Date.now() - entry.submittedAt;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return round2(sorted[middle]);
  }

  return round2((sorted[middle - 1] + sorted[middle]) / 2);
}

export function getReliabilityMetricsSnapshot(): ReliabilityMetricsSnapshot {
  const entries = metricsState.order
    .map((reviewId) => metricsState.entriesById.get(reviewId))
    .filter((entry): entry is ReviewMetricEntry => Boolean(entry));

  const submitted = entries.length;
  const completedEntries = entries.filter((entry) => entry.state === "COMPLETED");
  const completed = completedEntries.length;
  const pending = submitted - completed;

  const completionRate = submitted === 0 ? 0 : round2((completed / submitted) * 100);

  const verdictSecondsValues = completedEntries
    .filter((entry) => typeof entry.completedAt === "number")
    .map((entry) => (entry.completedAt as number - entry.submittedAt) / 1000);

  const medianVerdictSeconds = computeMedian(verdictSecondsValues);

  return {
    totals: {
      submitted,
      completed,
      pending,
      completionRate,
      medianVerdictSeconds,
      submissionErrors: metricsState.counters.submissionErrors,
      statusErrors: metricsState.counters.statusErrors,
    },
    recentReviews: [...entries]
      .reverse()
      .slice(0, 10)
      .map((entry) => {
        const verdictSeconds =
          typeof entry.completedAt === "number"
            ? round2((entry.completedAt - entry.submittedAt) / 1000)
            : undefined;

        return {
          reviewId: entry.reviewId,
          state: entry.state,
          submittedAt: new Date(entry.submittedAt).toISOString(),
          completedAt:
            typeof entry.completedAt === "number"
              ? new Date(entry.completedAt).toISOString()
              : undefined,
          verdict: entry.verdict,
          verdictSeconds,
        };
      }),
  };
}
