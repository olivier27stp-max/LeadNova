export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Filet de sécurité : une promesse rejetée oubliée est journalisée au lieu de passer inaperçue
    const g = globalThis as unknown as { __rejectionGuard?: boolean };
    if (!g.__rejectionGuard) {
      g.__rejectionGuard = true;
      process.on("unhandledRejection", (reason) => {
        console.error("[process] promesse rejetée non gérée :", reason instanceof Error ? reason.stack ?? reason.message : reason);
      });
    }
    try {
      const { startScheduler } = await import("./lib/scheduler");
      startScheduler();
    } catch (err) {
      console.error("[instrumentation] Failed to start scheduler:", err);
    }
  }
}
