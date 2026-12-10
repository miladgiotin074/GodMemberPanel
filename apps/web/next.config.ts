import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@gmp/shared"],
  // Updates build into a second directory while the live one keeps serving (scripts/lib-deploy.sh)
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Mini App is typically opened inside Telegram WebView
  allowedDevOrigins: ["*"],
};

export default nextConfig;
