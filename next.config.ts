import type { NextConfig } from "next";
import { REPORT_URI } from "./src/lib/reporting";

const securityHeaders = [
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "NEL",
    value: JSON.stringify({
      report_to: "default",
      max_age: 2592000,
      include_subdomains: true,
    }),
  },
  {
    key: "Report-To",
    value: JSON.stringify({
      group: "default",
      max_age: 2592000,
      endpoints: [{ url: REPORT_URI }],
      include_subdomains: true,
    }),
  },
  {
    key: "Reporting-Endpoints",
    value: `default="${REPORT_URI}"`,
  },
];

const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: [
    "ioredis",
    "postgres",
    "rss-parser",
  ],
  async rewrites() {
    return [
      {
        source: "/@:username",
        destination: "/bot/:username",
      },
      {
        source: "/@:username/followers",
        destination: "/bot/:username/followers",
      },
      {
        source: "/@:username/following",
        destination: "/bot/:username/following",
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
