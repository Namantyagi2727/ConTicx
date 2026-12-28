// This app takes test payments only. A live Stripe key anywhere in the
// environment stops the build and the server, whatever the variable is called.

export function liveKeyNames(env: Record<string, string | undefined>): string[] {
  return Object.keys(env).filter((name) => /^["'\s]*(sk|rk|pk)_live_/.test(env[name] ?? ""));
}

export function refuseLiveKeys(env: Record<string, string | undefined> = process.env): void {
  const names = liveKeyNames(env);
  if (names.length > 0) {
    // Names only, never values.
    throw new Error(`ConTicx runs in Stripe test mode only. Remove the live key from: ${names.join(", ")}`);
  }
}
