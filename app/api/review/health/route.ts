import { NextResponse } from "next/server";
import { BandRelayError, checkBandHealth } from "@/lib/band-collaboration";

export async function GET() {
  try {
    const health = await checkBandHealth();

    return NextResponse.json(health, {
      status: health.ok ? 200 : 503,
    });
  } catch (error) {
    if (error instanceof BandRelayError) {
      return NextResponse.json(
        {
          ok: false,
          error: error.message,
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      {
        ok: false,
        error: "Unable to run Band health check",
      },
      { status: 500 }
    );
  }
}
