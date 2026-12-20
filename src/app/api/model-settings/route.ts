import type { NextRequest } from "next/server";
import { jsonResponse, parseJsonBody, runRoute } from "@/lib/api/http";
import { updateModelSettingsSchema } from "@/lib/api/contracts";
import {
  getModelSettings,
  saveModelSettings,
} from "@/lib/config/modelSettings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return runRoute(request, async () => {
    return jsonResponse(getModelSettings());
  });
}

export async function PUT(request: NextRequest) {
  return runRoute(request, async () => {
    const body = await parseJsonBody(request, updateModelSettingsSchema);
    return jsonResponse(await saveModelSettings(body));
  });
}
