import { after, test } from "node:test";
import assert from "node:assert/strict";
import { setupRepo } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

setupRepo();
const turso = await startFakeTurso();
process.env.TURSO_DATABASE_URL = turso.url;
after(() => turso.close());
const { HttpDbClient } = await import("../src/db.ts");
const { backfillUnifiedWorks, runSchemaMigrations, verifyUnifiedWorks } = await import("../src/migrations.ts");
const client = new HttpDbClient(turso.url);

// Raise SEEDS (e.g. SEEDS=400) for a longer run when changing the works projection.
const SEEDS = Number(process.env.SEEDS ?? 40);
const STEPS = Number(process.env.STEPS ?? 25);
const NO_INITIAL_FULL = process.env.NO_INITIAL_FULL === "1";

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const snapshot = () =>
  JSON.stringify([
    turso.db.prepare("SELECT * FROM works ORDER BY work_id").all(),
    turso.db.prepare("SELECT * FROM work_identifiers ORDER BY scheme, value").all(),
    turso.db.prepare("SELECT scheme,value,existing_work_id,incoming_legacy_id FROM work_identifier_conflicts ORDER BY 1,2,3,4").all(),
    turso.db.prepare("SELECT * FROM screening_events ORDER BY id").all(),
  ]);

// Random pushes (papers and records inserted, deleted, linked, moved, decisions flipped): after each
// scoped refresh, verify is ok, a full backfill changes nothing, and a live paper keeps its work id.
test("scoped works refreshes over random pushes match the full backfill", async () => {
  await runSchemaMigrations(client);
  const failures: string[] = [];
  for (let seed = 1; seed <= SEEDS; seed++) {
    for (const t of ["work_identifiers", "work_identifier_conflicts", "screening_events", "works", "papers", "screening_log"]) {
      turso.db.exec(`DELETE FROM ${t}`);
    }
    // order matters for FK: events/ids reference works; we deleted all anyway
    const r = rng(seed);
    const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
    const P = ["p0", "p1", "p2", "p3"];
    const S = ["s0", "s1", "s2", "s3", "s4", "s5"];
    const papers = new Set<string>();
    const recs = new Map<string, { paper: string | null; decision: string }>();
    const log: string[] = [];
    const insertPaper = (id: string) => {
      turso.db.prepare("INSERT INTO papers (id, title, data, updated_at) VALUES (?, ?, ?, ?)").run(id, id, JSON.stringify({ id, title: id, doi: r() < 0.3 ? `10.1/${pick(["a", "b", "c"])}` : undefined }), "2026-01-01");
      papers.add(id);
    };
    const writeRec = (id: string) => {
      const rec = recs.get(id)!;
      turso.db.prepare("DELETE FROM screening_log WHERE id = ?").run(id);
      turso.db
        .prepare("INSERT INTO screening_log (id, paper_id, decision, title, date, has_abstract, data) VALUES (?, ?, ?, ?, ?, 0, ?)")
        .run(id, rec.paper, rec.decision, id, "2026-01-01", JSON.stringify({ id, paper_id: rec.paper ?? undefined, decision: rec.decision, doi: (rec as any).doi }));
    };
    const updRec = (id: string) => {
      const rec = recs.get(id)!;
      turso.db.prepare("UPDATE screening_log SET paper_id = ?, decision = ?, data = ? WHERE id = ?").run(rec.paper, rec.decision, JSON.stringify({ id, paper_id: rec.paper ?? undefined, decision: rec.decision }), id);
    };
    // initial state
    for (const p of P.slice(0, 2)) insertPaper(p);
    for (const s of S.slice(0, 3)) {
      recs.set(s, { paper: r() < 0.5 ? pick([...papers]) : null, decision: pick(["include", "exclude"]), doi: r() < 0.4 ? `10.1/${pick(["a", "b", "c"])}` : undefined } as any);
      writeRec(s);
    }
    log.push(`init papers=${[...papers]} recs=${JSON.stringify([...recs])}`);
    if (!NO_INITIAL_FULL) await backfillUnifiedWorks(client);
    const paperWorkFirst = new Map<string, string>();
    const record = () => {
      for (const p of papers) {
        const w = (turso.db.prepare("SELECT work_id FROM works WHERE legacy_paper_id = ?").all(p) as any[]);
        if (w.length !== 1) return `paper ${p} has ${w.length} works`;
        const prev = paperWorkFirst.get(p);
        if (prev && prev !== w[0].work_id) return `paper ${p} work changed ${prev} -> ${w[0].work_id}`;
        paperWorkFirst.set(p, w[0].work_id);
      }
      for (const [s, rec] of recs) {
        if (rec.paper && papers.has(rec.paper)) continue;
        const w = turso.db.prepare("SELECT work_id FROM works WHERE legacy_screening_id = ? AND legacy_paper_id IS NULL").all(s) as any[];
        if (w.length < 1) return `standalone ${s} has no work`;
      }
      return null;
    };
    let err = NO_INITIAL_FULL ? null : record();
    for (let step = 0; step < STEPS && !err; step++) {
      const op = Math.floor(r() * 7);
      let scope: { paperIds?: string[]; screeningIds?: string[] } = {};
      const absentP = P.filter((p) => !papers.has(p));
      const absentS = S.filter((s) => !recs.has(s));
      if (op === 0 && absentP.length) {
        const p = pick(absentP);
        insertPaper(p);
        scope = { paperIds: [p] };
        // often bring a record along in the same push
        if (recs.size && r() < 0.6) {
          const s = pick([...recs.keys()]);
          recs.get(s)!.paper = p;
          updRec(s);
          scope.screeningIds = [s];
        }
      } else if (op === 1 && papers.size) {
        const p = pick([...papers]);
        turso.db.prepare("DELETE FROM papers WHERE id = ?").run(p);
        papers.delete(p);
        paperWorkFirst.delete(p);
        scope = { paperIds: [p] };
      } else if (op === 2 && absentS.length) {
        const s = pick(absentS);
        recs.set(s, { paper: r() < 0.5 && papers.size ? pick([...papers]) : null, decision: pick(["include", "exclude"]), doi: r() < 0.4 ? `10.1/${pick(["a", "b", "c"])}` : undefined } as any);
        writeRec(s);
        scope = { screeningIds: [s] };
      } else if (op === 3 && recs.size) {
        const s = pick([...recs.keys()]);
        turso.db.prepare("DELETE FROM screening_log WHERE id = ?").run(s);
        recs.delete(s);
        scope = { screeningIds: [s] };
      } else if ((op === 4 || op === 5) && recs.size) {
        const s = pick([...recs.keys()]);
        recs.get(s)!.paper = r() < 0.4 || !papers.size ? null : pick([...papers]);
        updRec(s);
        scope = { screeningIds: [s] };
      } else if (op === 6 && recs.size) {
        const s = pick([...recs.keys()]);
        const rec = recs.get(s)!;
        rec.decision = rec.decision === "include" ? "exclude" : "include";
        updRec(s);
        scope = { screeningIds: [s] };
      } else continue;
      if (recs.size && r() < 0.25) {
        const s2 = pick([...recs.keys()]);
        recs.get(s2)!.paper = r() < 0.4 || !papers.size ? null : pick([...papers]);
        updRec(s2);
        scope.screeningIds = [...(scope.screeningIds ?? []), s2];
      }
      log.push(`op${op} scope=${JSON.stringify(scope)} papers=${[...papers]} recs=${JSON.stringify([...recs])}`);
      await backfillUnifiedWorks(client, scope);
      const a = snapshot();
      const v = await verifyUnifiedWorks(client);
      if (!v.ok) { err = "verify not ok after scoped"; break; }
      err = record();
      if (err) break;
      await backfillUnifiedWorks(client);
      const b = snapshot();
      if (a !== b) { err = "full after scoped changed something"; break; }
      await backfillUnifiedWorks(client);
      if (snapshot() !== b) { err = "second full changed something"; break; }
    }
    if (err) failures.push(`seed ${seed}: ${err}\n  ` + log.join("\n  ") + "\n  works=" + JSON.stringify(turso.db.prepare("SELECT work_id, legacy_paper_id, legacy_screening_id FROM works").all()));
  }
  console.log(`failures: ${failures.length}/${SEEDS}`);
  const kinds = new Map<string, number>();
  for (const f of failures) { const k = f.split("\n")[0].replace(/^seed \d+: /, "").replace(/wrk_\w+/g, "W").replace(/\b[ps]\d\b/g, "X"); kinds.set(k, (kinds.get(k) ?? 0) + 1); }
  console.log(JSON.stringify([...kinds]));
  for (const f of failures.slice(0, 3)) console.log(f);
  assert.equal(failures.length, 0, failures[0]);
});
