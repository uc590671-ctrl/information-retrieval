import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseIdParam,
  parseJsonBody,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import { searchRequestSchema } from "@/lib/api/contracts";
import { searchKnowledgeBase } from "@/lib/services/searchService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return runRoute(request, async ({ requestId }) => {
    const { id } = await resolveRouteParams(context);
    const knowledgeBaseId = parseIdParam(id, "知识库 ID");
    const body = await parseJsonBody(request, searchRequestSchema);
    const response = await searchKnowledgeBase(knowledgeBaseId, body, { requestId });
    return jsonResponse(response);
  });
}
