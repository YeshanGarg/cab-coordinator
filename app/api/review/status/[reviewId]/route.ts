import { NextRequest, NextResponse } from "next/server";
import { BandRelayError, fetchBandReviewStatus } from "@/lib/band-collaboration";
import {
  getReviewSubmissionAgeMs,
  recordReviewCompleted,
  recordStatusError,
} from "@/lib/reliability-metrics";

interface Params {
  params: Promise<{
    reviewId: string;
  }>;
}

const pendingFirstSeenByReviewId = new Map<string, number>();

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new BandRelayError(timeoutMessage));
    }, timeoutMs);
  });

  try {
    return await Promise.race([operation, timeoutPromise]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

export async function GET(_request: NextRequest, { params }: Params) {
  try {
    const timeoutMs = Number(process.env.CAB_STATUS_TIMEOUT_MS ?? "90000");
    const fetchTimeoutMs = Number(process.env.CAB_STATUS_FETCH_TIMEOUT_MS ?? "12000");
    const { reviewId } = await params;
    const normalizedReviewId = reviewId?.trim();
    const requestUrl = "nextUrl" in _request && _request.nextUrl
      ? _request.nextUrl
      : new URL(_request.url);
    const chatRoomId = requestUrl.searchParams.get("chatRoomId")?.trim();

    if (!normalizedReviewId) {
      return NextResponse.json({ error: "Missing reviewId" }, { status: 400 });
    }

    let status;
    try {
      status = await withTimeout(
        fetchBandReviewStatus(normalizedReviewId, chatRoomId),
        fetchTimeoutMs,
        `Band status fetch timed out after ${fetchTimeoutMs}ms.`
      );
    } catch (error) {
      if (
        error instanceof BandRelayError
        && error.message.includes("timed out")
      ) {
        // Timeout on Band fetch; return pending status with no startedAt
        // so that metrics age calculation will be used in fallback logic
        status = {
          reviewId: normalizedReviewId,
          completed: false,
        };
      } else {
        throw error;
      }
    }
    if (status.completed) {
      pendingFirstSeenByReviewId.delete(normalizedReviewId);
      recordReviewCompleted(normalizedReviewId, status.verdict);
      return NextResponse.json(status);
    }

    const startedAtMs = status.startedAt ? Date.parse(status.startedAt) : Number.NaN;
    const derivedAgeMs = Number.isFinite(startedAtMs) ? Date.now() - startedAtMs : undefined;
    const metricAgeMs = getReviewSubmissionAgeMs(normalizedReviewId);
    const firstSeenAt = pendingFirstSeenByReviewId.get(normalizedReviewId) ?? Date.now();
    pendingFirstSeenByReviewId.set(normalizedReviewId, firstSeenAt);
    const pendingAgeMs = Date.now() - firstSeenAt;
    const ageMs = derivedAgeMs ?? metricAgeMs ?? pendingAgeMs;
    if (typeof ageMs === "number" && ageMs >= timeoutMs) {
      const fallbackStatus = {
        reviewId: normalizedReviewId,
        completed: true,
        verdict: "HUMAN_REVIEW_REQUIRED" as const,
        riskLevel: "HIGH" as const,
        humanGate: {
          required: true,
          status: "PENDING" as const,
          reason:
            "Band workflow timed out waiting for a Policy Engine verdict. Manual review is required.",
        },
        finding: {
          agentName: "System",
          summary:
            "Policy verdict did not arrive before timeout; returning deterministic human-review fallback.",
          confidence: 1,
          evidence: [
            `Timeout threshold: ${timeoutMs}ms`,
            `Observed age: ${ageMs}ms`,
          ],
        },
      };

      recordReviewCompleted(normalizedReviewId, fallbackStatus.verdict);
      return NextResponse.json(fallbackStatus);
    }

    return NextResponse.json(status);
  } catch (error) {
    recordStatusError();

    if (error instanceof BandRelayError) {
      return NextResponse.json(
        { error: error.message },
        { status: 503 }
      );
    }

    return NextResponse.json(
      { error: "Unable to fetch review status" },
      { status: 500 }
    );
  }
}
