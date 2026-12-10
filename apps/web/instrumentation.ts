/**
 * Runs once when the server starts. The Node-only work lives in
 * instrumentation-node.ts so the Edge bundle (middleware) never pulls in pg.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./instrumentation-node");
  }
}
