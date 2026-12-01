export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { sweepExpiredHides } = await import("./lib/moderation");

    const g = globalThis as unknown as {
      __modSweeper?: ReturnType<typeof setInterval>;
    };

    if (!g.__modSweeper) {
      const tick = () => void sweepExpiredHides().catch(() => undefined);

      tick();

      const id = setInterval(tick, 60_000);

      if (typeof id === "object" && id !== null && "unref" in id) {
        (id as NodeJS.Timeout).unref();
      }

      g.__modSweeper = id;
    }
  }
}