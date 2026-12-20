import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseIdParam,
  parseJsonBody,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import { chatRequestSchema } from "@/lib/api/contracts";
import { answerQuestion } from "@/lib/services/chatService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return runRoute(request, async ({ requestId }) => {
    const { id } = await resolveRouteParams(context);
    const knowledgeBaseId = parseIdParam(id, "知识库 ID");
    const body = await parseJsonBody(request, chatRequestSchema);
    const response = await answerQuestion(knowledgeBaseId, body, { requestId });
    return jsonResponse(response);
  });
}
