import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@gmp/shared"],
  // Mini App is typically opened inside Telegram WebView
  allowedDevOrigins: ["*"],
};

export default nextConfig;
