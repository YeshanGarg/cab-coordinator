import { NextResponse } from "next/server";
import { getReliabilityMetricsSnapshot } from "@/lib/reliability-metrics";

export async function GET() {
  const snapshot = getReliabilityMetricsSnapshot();
  return NextResponse.json(snapshot);
}
