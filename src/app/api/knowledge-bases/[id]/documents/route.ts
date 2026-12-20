import type { NextRequest } from "next/server";
import {
  assertMultipartSizeAllowed,
  invalidRequest,
  jsonResponse,
  parseIdParam,
  resolveRouteParams,
  runRoute,
} from "@/lib/api/http";
import {
  createDocumentJob,
  listDocumentSummaries,
} from "@/lib/services/documentService";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return runRoute(request, async () => {
    const { id } = await resolveRouteParams(context);
    const knowledgeBaseId = parseIdParam(id, "知识库 ID");
    const limitParam = request.nextUrl.searchParams.get("limit");
    const offsetParam = request.nextUrl.searchParams.get("offset");
    const limit = limitParam ? Number(limitParam) : undefined;
    const offset = offsetParam ? Number(offsetParam) : undefined;
    if (
      (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) ||
      (offset !== undefined && (!Number.isInteger(offset) || offset < 0))
    ) {
      throw invalidRequest("分页参数非法（limit: 1-500，offset >= 0）。");
    }
    const documents = listDocumentSummaries(knowledgeBaseId, { limit, offset });
    return jsonResponse({ documents });
  });
}

export async function POST(request: NextRequest, context: RouteContext) {
  return runRoute(request, async ({ requestId: requestIdFromCtx }) => {
    const { id } = await resolveRouteParams(context);
    const knowledgeBaseId = parseIdParam(id, "知识库 ID");
    assertMultipartSizeAllowed(request);

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw invalidRequest("上传请求格式非法，需要 multipart/form-data 且包含 file 字段。");
    }
    const entry = form.get("file");
    if (
      !entry ||
      typeof entry === "string" ||
      typeof (entry as File).arrayBuffer !== "function"
    ) {
      throw invalidRequest("缺少上传文件字段 file。");
    }
    const file = entry as File;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const idempotencyKey = request.headers.get("idempotency-key");
    const result = await createDocumentJob(
      knowledgeBaseId,
      {
        filename: file.name || "upload.bin",
        bytes,
        idempotencyKey,
      },
      { requestId: requestIdFromCtx },
    );
    return jsonResponse(result, 202);
  });
}
