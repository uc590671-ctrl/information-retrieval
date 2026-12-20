import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Native/CPU heavy or Node-only libraries must stay outside the bundler.
  serverExternalPackages: ["pdf-parse", "pdfjs-dist", "mammoth", "gpt-tokenizer"],
  poweredByHeader: false,
  // Keep response bodies small and errors readable in local development.
  experimental: {},
};

export default nextConfig;
