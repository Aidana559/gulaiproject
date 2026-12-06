/**
 * Проверка скорости основных маршрутов в production.
 *
 * Запуск:
 *   NEXT_URL=https://your-domain.example npm run build && npm start &
 *   node scripts/perf-check.mjs
 *
 * Или локально после `npm run build && npm start`:
 *   NEXT_URL=http://localhost:3000 node scripts/perf-check.mjs
 *
 * Опционально Lighthouse (нужен Chrome):
 *   npx lighthouse $NEXT_URL --only-categories=performance --quiet --chrome-flags="--headless"
 */

const BASE = (process.env.NEXT_URL || "http://localhost:3000").replace(/\/$/, "");

const ROUTES = [
  "/",
  "/catalog",
  "/about",
  "/login",
  "/messages",
  "/notifications",
  "/api/taxonomy",
  "/api/books?limit=24&page=1",
];

async function timeGet(path) {
  const url = BASE + path;
  const t0 = performance.now();
  let status = 0;
  let bytes = 0;
  try {
    const res = await fetch(url, {
      headers: { Accept: "text/html,application/json" },
      redirect: "follow",
    });
    status = res.status;
    const buf = Buffer.from(await res.arrayBuffer());
    bytes = buf.length;
  } catch (e) {
    return { path, error: String(e.message || e), ms: Math.round(performance.now() - t0) };
  }
  return { path, status, bytes, ms: Math.round(performance.now() - t0) };
}

console.log(`Perf check against ${BASE}\n`);
const rows = [];
for (const path of ROUTES) {
  // прогрев
  await timeGet(path);
  const a = await timeGet(path);
  const b = await timeGet(path);
  const best = [a, b].filter((x) => !x.error).sort((x, y) => x.ms - y.ms)[0] || a;
  rows.push(best);
  if (best.error) console.log(`  FAIL  ${path}  ${best.error}`);
  else console.log(`  ${String(best.ms).padStart(5)} ms  ${String(best.status).padStart(3)}  ${String(best.bytes).padStart(8)} B  ${path}`);
}

const ok = rows.filter((r) => !r.error && r.status < 400);
const slow = ok.filter((r) => r.ms > 800);
console.log("\n--- summary ---");
console.log(`ok: ${ok.length}/${rows.length}`);
if (slow.length) {
  console.log("slow (>800ms):");
  for (const r of slow) console.log(`  ${r.ms} ms  ${r.path}`);
} else if (ok.length) {
  console.log("no route above 800ms (warm)");
}

const out = {
  base: BASE,
  at: new Date().toISOString(),
  rows,
};
await import("node:fs/promises").then((fs) =>
  fs.writeFile("perf-report.json", JSON.stringify(out, null, 2)),
);
console.log("\nwrote perf-report.json");
