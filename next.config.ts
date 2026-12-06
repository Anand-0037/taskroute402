import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // Let the dev client load when opened via the loopback IP (e.g. WSL / Windows browsers) as well as localhost.
  allowedDevOrigins: ["127.0.0.1"],
  async headers() {
    return [{
      source: "/api/:path*",
      headers: [{ key: "X-Robots-Tag", value: "noindex" }],
    }];
  },
};

export default nextConfig;
