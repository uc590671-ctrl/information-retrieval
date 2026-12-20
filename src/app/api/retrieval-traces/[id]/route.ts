import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseIdParam,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import { getRetrievalTrace } from "@/lib/storage/traceRepo";
import { AppError } from "@/lib/domain/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    const trace = getRetrievalTrace(parseIdParam(id, "追踪 ID"));
    if (!trace) {
      throw new AppError("TRACE_NOT_FOUND", "检索追踪记录不存在。", { retryable: false });
    }
    return jsonResponse({ trace });
  });
}
