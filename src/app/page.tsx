export const dynamic = "force-dynamic";

import { getRuntimeContext } from "@/lib/runtime";
import Workspace from "@/components/Workspace";

export default function Page() {
  const { modelStatus, config } = getRuntimeContext();
  return (
    <Workspace
      modelStatus={modelStatus}
      uploadLimits={{
        maxBytes: config.maxUploadBytes,
        allowedExtensions: config.allowedExtensions,
      }}
    />
  );
}
