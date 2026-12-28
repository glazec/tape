import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";

const commit = process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.GITHUB_SHA ?? "";

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_TAPE_COMMIT: /^[a-f0-9]{40}$/i.test(commit) ? commit.slice(0, 12) : "unknown",
  },
  allowedDevOrigins: ["127.0.0.1"],
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "cdn.sanity.io",
        pathname: "/images/**",
      },
      {
        protocol: "https",
        hostname: "www.google.com",
        pathname: "/s2/favicons",
      },
    ],
  },
  outputFileTracingIncludes: {
    "/api/inngest": ["./node_modules/ffmpeg-static/ffmpeg"],
    "/api/meetings/*/audio": ["./node_modules/ffmpeg-static/ffmpeg"],
  },
};

export default withSentryConfig(nextConfig, {
  authToken: process.env.SENTRY_AUTH_TOKEN,
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
  },
  org: "iosg",
  project: "tape",
  silent: !process.env.CI,
  sourcemaps: {
    deleteSourcemapsAfterUpload: true,
  },
});
