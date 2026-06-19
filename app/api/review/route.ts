import { NextResponse, NextRequest } from "next/server";
import { reviewEngine } from "@/lib/review-engine";
import { BandRelayError } from "@/lib/band-collaboration";
import { recordReviewSubmitted, recordSubmissionError } from "@/lib/reliability-metrics";
import { z } from "zod";

const changeRequestSchema = z.object({
  title: z.string().min(3),
  description: z.string().min(10),
  diff: z.string().min(10),
  environment: z.enum([
    "DEVELOPMENT",
    "STAGING",
    "PRODUCTION",
  ]),
  githubUrl: z.string().url().optional(),
});

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const parsed = changeRequestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid change request payload",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const result = await reviewEngine(parsed.data);
    recordReviewSubmitted(result.reviewId);
    return NextResponse.json(result);
  } catch (error) {
    recordSubmissionError();

    if (error instanceof BandRelayError) {
      return NextResponse.json(
        { error: error.message },
        { status: 503 }
      );
    }

    return NextResponse.json(
      { error: "Unable to process review request" },
      { status: 500 }
    );
  }
}
