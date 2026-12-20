import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseIdParam,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import { getDocumentStatus } from "@/lib/services/documentService";
import { deleteDocument } from "@/lib/services/deletionService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    return jsonResponse({
      document: getDocumentStatus(parseIdParam(id, "文档 ID")),
    });
  });
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    const result = await deleteDocument(parseIdParam(id, "文档 ID"));
    return jsonResponse(result);
  });
}
