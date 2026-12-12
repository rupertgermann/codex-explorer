import { type NextRequest, NextResponse } from "next/server";
import { generateUsageData, readCachedUsageData } from "@/lib/usage-repository";
import { usageRangeError, type UsageProgress } from "@/lib/usage-report";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
    return NextResponse.json(readCachedUsageData(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not load the saved usage report." }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}

// Streaming requires an explicit opt-in. Wildcards alone keep the JSON response.
function wantsProgress(accept: string | null) {
  const weights = new Map<string, number>();
  for (const range of accept?.toLowerCase().split(",") ?? []) {
    const [type, ...params] = range.trim().split(/\s*;\s*/);
    const quality = Number(params.find(param => param.startsWith("q="))?.slice(2) ?? 1);
    if (quality >= 0 && quality <= 1) weights.set(type, Math.max(weights.get(type) ?? 0, quality));
  }
  const stream = weights.get("application/x-ndjson") ?? 0;
  const json = weights.get("application/json") ?? weights.get("application/*") ?? weights.get("*/*") ?? 0;
  return stream > 0 && stream >= json;
}

export async function POST(request: NextRequest) {
  const since = Date.parse(request.nextUrl.searchParams.get("since") ?? "") / 1000;
  const until = Date.parse(request.nextUrl.searchParams.get("until") ?? "") / 1000;
  const error = usageRangeError(since, until);
  if (error) return NextResponse.json({ error }, { status: 400 });
  if (wantsProgress(request.headers.get("Accept"))) return streamReport(since, until, request.signal);
  try {
    return NextResponse.json(await generateUsageData(since, until, { signal: request.signal }), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not read usage telemetry." }, { status: 500 });
  }
}

// Keep progress and the final report on the same request, even with multiple tabs.
function streamReport(since: number, until: number, requestSignal: AbortSignal) {
  const abort = new AbortController();
  const signal = AbortSignal.any([requestSignal, abort.signal]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (value: unknown) => controller.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
      let phase: UsageProgress["phase"] | undefined, lastSent = 0;
      const onProgress = (update: UsageProgress) => {
        const now = Date.now();
        if (phase === update.phase && now - lastSent < 500) return;
        phase = update.phase;
        lastSent = now;
        send(update);
      };
      try {
        const report = await generateUsageData(since, until, { signal, onProgress });
        if (!signal.aborted) send(report);
      } catch (error) {
        if (!signal.aborted) send({ error: error instanceof Error ? error.message : "Could not read usage telemetry." });
      } finally {
        if (!abort.signal.aborted) controller.close();
        abort.abort();
      }
    },
    cancel() { abort.abort(); },
  });
  return new Response(stream, { headers: {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
  } });
}
