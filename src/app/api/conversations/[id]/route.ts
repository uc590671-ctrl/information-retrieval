import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseIdParam,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import {
  deleteConversationById,
  getConversationDetail,
} from "@/lib/services/conversationService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    return jsonResponse(getConversationDetail(parseIdParam(id, "会话 ID")));
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    return jsonResponse(deleteConversationById(parseIdParam(id, "会话 ID")));
  });
}
