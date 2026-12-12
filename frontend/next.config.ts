import type { NextConfig } from "next";

const backendUrl = (process.env.BACKEND_URL ?? "http://localhost:3000").replace(/\/+$/, "");

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    proxyTimeout: 1_800_000,
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }
        ]
      }
    ];
  },
  async redirects() {
    return [
      {
        source: "/404",
        destination: "/erro/404",
        permanent: false
      }
    ];
  },
  async rewrites() {
    return [
      {
        source: "/api",
        destination: `${backendUrl}/api`,
      },
      {
        source: "/api/",
        destination: `${backendUrl}/api/`,
      },
      {
        source: "/api/:path*",
        destination: `${backendUrl}/api/:path*`,
      },
      {
        source: "/storage/:path*",
        destination: `${backendUrl}/storage/:path*`,
      },
      {
        source: "/preview/ttp",
        destination: `${backendUrl}/preview/ttp`,
      },
      {
        source: "/assets/html-to-image.js",
        destination: `${backendUrl}/assets/html-to-image.js`,
      },
    ];
  },
};

export default nextConfig;
