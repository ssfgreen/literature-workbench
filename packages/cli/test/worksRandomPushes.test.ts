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
const STEPS = Number(process.env.STEPS ?? 30);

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

// Random pushes of 1 to 3 changes (papers inserted, updated, deleted; records inserted, deleted, linked
// to a paper, to a missing paper or to "", decisions flipped). After each scoped refresh: verify is ok,
// the live works mirror the legacy rows exactly (one per paper, keeping its work id across a delete and
// re-insert; one per record not linked to an existing paper; nothing else), and a full backfill
// changes nothing.
test("scoped works refreshes over random pushes keep the live works an exact mirror", async () => {
  await runSchemaMigrations(client);
  const failures: string[] = [];
  for (let seed = 1; seed <= SEEDS; seed++) {
    for (const t of ["work_identifiers", "work_identifier_conflicts", "screening_events", "works", "papers", "screening_log"]) turso.db.exec(`DELETE FROM ${t}`);
    const r = rng(seed);
    const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
    const P = ["p0", "p1", "p2", "p3", "p4"];
    const S = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"];
    const papers = new Set<string>();
    const recs = new Map<string, { paper: string | null; decision: string }>();
    const log: string[] = [];
    const insertPaper = (id: string) => {
      turso.db.prepare("INSERT INTO papers (id, title, data, updated_at) VALUES (?, ?, ?, ?)").run(id, id, JSON.stringify({ id, title: id, n: r() }), "2026-01-01");
      papers.add(id);
    };
    const randLink = () => {
      const x = r();
      if (x < 0.3) return null;
      if (x < 0.4) return "";
      if (x < 0.55) return pick(P); // may be absent: dangling
      return papers.size ? pick([...papers]) : null;
    };
    const writeRec = (id: string) => {
      const rec = recs.get(id)!;
      turso.db.prepare("DELETE FROM screening_log WHERE id = ?").run(id);
      turso.db.prepare("INSERT INTO screening_log (id, paper_id, decision, title, date, has_abstract, data) VALUES (?, ?, ?, ?, ?, 0, ?)")
        .run(id, rec.paper, rec.decision, id, "2026-01-01", JSON.stringify({ id, paper_id: rec.paper ?? undefined, decision: rec.decision }));
    };
    const updRec = (id: string) => {
      const rec = recs.get(id)!;
      turso.db.prepare("UPDATE screening_log SET paper_id = ?, decision = ?, data = ? WHERE id = ?").run(rec.paper, rec.decision, JSON.stringify({ id, paper_id: rec.paper ?? undefined, decision: rec.decision }), id);
    };
    for (const p of P.slice(0, 2)) insertPaper(p);
    for (const s of S.slice(0, 4)) { recs.set(s, { paper: randLink(), decision: pick(["include", "exclude"]) }); writeRec(s); }
    log.push(`init papers=${[...papers]} recs=${JSON.stringify([...recs])}`);
    await backfillUnifiedWorks(client);
    const everWork = new Map<string, string>();
    const check = (): string | null => {
      const live = turso.db.prepare("SELECT work_id, legacy_paper_id lp, legacy_screening_id ls FROM works WHERE retired_at IS NULL").all() as any[];
      let expected = 0;
      for (const p of papers) {
        expected++;
        const w = live.filter((x) => x.lp === p);
        if (w.length !== 1) return `paper ${p} has ${w.length} live works`;
        const prev = everWork.get(p);
        if (prev && prev !== w[0].work_id) return `paper ${p} work changed`;
        everWork.set(p, w[0].work_id);
      }
      for (const [s, rec] of recs) {
        if (rec.paper && papers.has(rec.paper)) continue;
        expected++;
        const w = live.filter((x) => x.lp === null && x.ls === s);
        if (w.length !== 1) return `standalone ${s} has ${w.length} live works`;
      }
      if (live.length !== expected) return `live ${live.length} != expected ${expected}`;
      return null;
    };
    let err = check();
    for (let step = 0; step < STEPS && !err; step++) {
      const scopeP = new Set<string>();
      const scopeS = new Set<string>();
      const nOps = 1 + Math.floor(r() * 3);
      for (let k = 0; k < nOps; k++) {
        const op = Math.floor(r() * 8);
        const absentP = P.filter((p) => !papers.has(p));
        const absentS = S.filter((s) => !recs.has(s));
        if (op === 0 && absentP.length) { const p = pick(absentP); insertPaper(p); scopeP.add(p); }
        else if (op === 1 && papers.size) { const p = pick([...papers]); turso.db.prepare("DELETE FROM papers WHERE id = ?").run(p); papers.delete(p); scopeP.add(p); }
        else if (op === 2 && papers.size) { const p = pick([...papers]); turso.db.prepare("UPDATE papers SET data = ? WHERE id = ?").run(JSON.stringify({ id: p, title: p, n: r() }), p); scopeP.add(p); }
        else if (op === 3 && absentS.length) { const s = pick(absentS); recs.set(s, { paper: randLink(), decision: pick(["include", "exclude"]) }); writeRec(s); scopeS.add(s); }
        else if (op === 4 && recs.size) { const s = pick([...recs.keys()]); turso.db.prepare("DELETE FROM screening_log WHERE id = ?").run(s); recs.delete(s); scopeS.add(s); }
        else if ((op === 5 || op === 6) && recs.size) { const s = pick([...recs.keys()]); recs.get(s)!.paper = randLink(); updRec(s); scopeS.add(s); }
        else if (op === 7 && recs.size) { const s = pick([...recs.keys()]); const rec = recs.get(s)!; rec.decision = rec.decision === "include" ? "exclude" : "include"; updRec(s); scopeS.add(s); }
      }
      if (!scopeP.size && !scopeS.size) continue;
      const scope = { paperIds: [...scopeP], screeningIds: [...scopeS] };
      log.push(`scope=${JSON.stringify(scope)} papers=${[...papers]} recs=${JSON.stringify([...recs])}`);
      await backfillUnifiedWorks(client, scope);
      const a = snapshot();
      const v = await verifyUnifiedWorks(client);
      if (!v.ok) { err = `verify not ok ${JSON.stringify(v)}`; break; }
      err = check();
      if (err) break;
      await backfillUnifiedWorks(client);
      if (snapshot() !== a) { err = "full after scoped changed something"; break; }
    }
    if (err) failures.push(`seed ${seed}: ${err}\n  ` + log.join("\n  ") + "\n  works=" + JSON.stringify(turso.db.prepare("SELECT work_id, legacy_paper_id, legacy_screening_id, retired_at FROM works").all()));
  }
  const kinds = new Map<string, number>();
  for (const f of failures) { const k = f.split("\n")[0].replace(/^seed \d+: /, "").replace(/\b[ps]\d\b/g, "X").replace(/\d+/g, "N"); kinds.set(k, (kinds.get(k) ?? 0) + 1); }
  console.log(`failures: ${failures.length}/${SEEDS}`, JSON.stringify([...kinds]));
  for (const f of failures.slice(0, 2)) console.log(f);
  assert.equal(failures.length, 0, failures[0]);
});
