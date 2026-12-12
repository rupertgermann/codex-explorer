import { type NextRequest, NextResponse } from "next/server";
import { SessionRepository } from "@/lib/sessions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  try {
    const catalog = await new SessionRepository().catalog({
      refresh: request.nextUrl.searchParams.get("refresh") === "1",
      allowPartial: true,
      signal: request.signal,
    });
    return NextResponse.json(catalog, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Could not inspect Codex sessions." },
      { status: 500 },
    );
  }
}
