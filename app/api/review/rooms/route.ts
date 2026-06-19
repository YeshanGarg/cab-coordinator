import { NextResponse } from "next/server";
import { BandRelayError, fetchBandRoomsOverview } from "@/lib/band-collaboration";

export async function GET() {
  try {
    const overview = await fetchBandRoomsOverview();
    return NextResponse.json(overview, { status: 200 });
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
        error: "Unable to list Band rooms",
      },
      { status: 500 }
    );
  }
}
