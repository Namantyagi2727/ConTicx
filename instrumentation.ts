// Runs once before the server handles its first request.

import { refuseLiveKeys } from "./lib/live-keys";

export function register(): void {
  refuseLiveKeys();
}
