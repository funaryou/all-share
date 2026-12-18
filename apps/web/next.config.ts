import type { NextConfig } from "next";

// Same-origin /api proxy: the browser only talks to the Web origin, so the
// session cookie issued by the API lands on the Web origin and is kept by
// the browser alone. API_ORIGIN is read on the Next server side only and
// defaults to the local API origin.
const apiOrigin = (process.env.API_ORIGIN ?? "http://127.0.0.1:8787").replace(
  /\/+$/,
  "",
);

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${apiOrigin}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
