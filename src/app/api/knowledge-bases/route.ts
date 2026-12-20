import type { NextRequest } from "next/server";
import {
  jsonResponse,
  parseJsonBody,
  runRoute,
} from "@/lib/api/http";
import { createKnowledgeBaseSchema } from "@/lib/api/contracts";
import {
  createKnowledgeBase,
  listKnowledgeBases,
} from "@/lib/storage/knowledgeBaseRepo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return runRoute(request, async () => {
    return jsonResponse({ knowledgeBases: listKnowledgeBases() });
  });
}

export async function POST(request: NextRequest) {
  return runRoute(request, async () => {
    const body = await parseJsonBody(request, createKnowledgeBaseSchema);
    const kb = createKnowledgeBase({ name: body.name });
    return jsonResponse(
      {
        ...kb,
        documentCount: 0,
        completedDocumentCount: 0,
        conversationCount: 0,
      },
      201,
    );
  });
}
