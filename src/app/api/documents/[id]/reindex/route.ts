import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseIdParam,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import { requestRebuildDocumentIndex } from "@/lib/services/documentService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return runRoute(request, async ({ requestId }) => {
    const { id } = await resolveRouteParams(context);
    const result = requestRebuildDocumentIndex(parseIdParam(id, "文档 ID"), {
      requestId,
    });
    return jsonResponse(result, result.queued ? 202 : 200);
  });
}
