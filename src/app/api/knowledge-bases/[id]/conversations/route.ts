import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseIdParam,
  parseJsonBody,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import { createConversationSchema } from "@/lib/api/contracts";
import {
  createConversationForKnowledgeBase,
  listConversationSummaries,
} from "@/lib/services/conversationService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    const knowledgeBaseId = parseIdParam(id, "知识库 ID");
    return jsonResponse(listConversationSummaries(knowledgeBaseId));
  });
}

export async function POST(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    const knowledgeBaseId = parseIdParam(id, "知识库 ID");
    const body = await parseJsonBody(request, createConversationSchema, {
      allowEmpty: true,
    });
    return jsonResponse(
      createConversationForKnowledgeBase(knowledgeBaseId, body.title),
      201,
    );
  });
}
