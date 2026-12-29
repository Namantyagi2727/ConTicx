import type { NextConfig } from "next";
import { refuseLiveKeys } from "./lib/live-keys";

// Also here, so a live key can't be built into the browser code.
refuseLiveKeys();

const nextConfig: NextConfig = {
  // Don't let `next dev` write agent instruction files into the repo.
  agentRules: false,
};

export default nextConfig;
