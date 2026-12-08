import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupRepo } from "./helpers/repo.ts";
import { startFakeTurso } from "./helpers/fakeTurso.ts";

const dir = setupRepo();
const turso = await startFakeTurso();
after(() => turso.close());

const {
  loadLitConfig,
  resetLitConfigCache,
  generateStarterConfig,
  findLitConfigPath,
  extractViewerConfig,
} = await import("../src/litConfig.ts");
const { loadEnv, makeProxyUrl, resetEnvCache } = await import("../src/config.ts");
const { disciplineFromVenue, resolveDiscipline, splitEducation } = await import("../src/discipline.ts");
const { preScreenCandidate } = await import("../src/prisma.ts");
const { parseAgentScreen } = await import("../src/agentScreen.ts");
const { colourClassOf } = await import("../src/zoteroReading.ts");
const { runConfigPush, runDbMigrate, runDbPush } = await import("../src/dbSync.ts");

const run = { run_id: "test-run", model: "sonnet", prompt: "v1", date: "2026-12-07" };

function writeConfig(yamlText: string, relPath = "lit.config.yaml"): string {
  const target = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, yamlText, "utf8");
  resetLitConfigCache();
  resetEnvCache();
  return target;
}

function clearConfigs(): void {
  for (const rel of ["lit.config.yaml", "research/lit.config.yaml"]) {
    const p = path.join(dir, rel);
    if (fs.existsSync(p)) fs.rmSync(p);
  }
  resetLitConfigCache();
  resetEnvCache();
}

test("1. absent lit.config.yaml returns {} and preserves exact default behaviour", () => {
  clearConfigs();
  assert.equal(findLitConfigPath(dir), null);
  assert.deepEqual(loadLitConfig(), {});

  // Disciplines: built-in rules + education split + ACL Anthology DOI
  assert.equal(disciplineFromVenue({ venue: "CHI 2025" }), "HCI");
  assert.equal(disciplineFromVenue({ venue: "EMNLP" }), "NLP");
  assert.equal(disciplineFromVenue({ doi: "10.18653/v1/2024.acl-long.1" }), "NLP");
  assert.equal(disciplineFromVenue({ doi: "10.18653/v1/2024.bea-1.2" }), "AIEd");
  assert.equal(
    resolveDiscipline({ venue: "Teaching and Teacher Education", title: "Teacher self-efficacy beliefs" }),
    "Education"
  );
  assert.equal(
    resolveDiscipline({ venue: "Teaching and Teacher Education", title: "ChatGPT in teacher lesson planning" }),
    "AIEd"
  );

  // Pre-screen: built-in DOMAIN_CONTEXT_RE + MECHANISM_RE
  const pass = preScreenCandidate(
    "LLM chatbots and cognitive offloading",
    "In a controlled classroom experiment with undergraduate participants, students showed overreliance and reduced critical thinking when solving reasoning tasks with language model assistants across three consecutive sessions."
  );
  assert.equal(pass.decision, "maybe");
  assert.ok(pass.matched_terms.context.length > 0);
  assert.ok(pass.matched_terms.mechanism.length > 0);

  const noMech = preScreenCandidate(
    "GPT-4 overview",
    "This technical survey summarizes benchmark architectures, parameter counts, and pretraining datasets across several recently released large language models without evaluating user behavior."
  );
  assert.equal(noMech.decision, "exclude");
  assert.equal(noMech.reason, "no_metacognition_offloading");

  const offTopic = preScreenCandidate(
    "Soil nitrogen dynamics",
    "Field measurements of nitrogen mineralization and microbial respiration were collected across twelve temperate forest plots over three consecutive growing seasons."
  );
  assert.equal(offTopic.decision, "exclude");
  assert.equal(offTopic.reason, "off_topic");

  // Agent screen: default 4 criteria [0..3], proximity [0..10]
  const parsed = parseAgentScreen(
    {
      proximity: 6,
      include: 1,
      human_thinking: 2,
      model_behaviour: 1,
      lineage_role: 0,
      setting_closeness: 3,
    },
    run
  );
  assert.equal(typeof parsed, "object");
  if (typeof parsed !== "string") {
    assert.equal(parsed.proximity, 6);
    assert.equal(parsed.base_proximity, undefined);
    assert.equal(parsed.human_thinking, 2);
  }
  assert.equal(
    parseAgentScreen({ proximity: 6, include: 1, human_thinking: 2, model_behaviour: 1, lineage_role: 0 }, run),
    "setting_closeness is not an integer from 0 to 3"
  );
  assert.equal(colourClassOf("#a28ae5"), "purple");
});

test("2. custom biomedical/climate config overrides disciplines, pre-screen, and project env fallbacks", () => {
  clearConfigs();
  const prevEmail = process.env.CONTACT_EMAIL;
  const prevProxy = process.env.UOE_PROXY_PREFIX;
  delete process.env.CONTACT_EMAIL;
  delete process.env.UOE_PROXY_PREFIX;

  try {
    writeConfig(String.raw`
project:
  name: "Clinical Heatwave Cohort Review"
  owner_label: "Dr. Rivera"
  contact_email: "biomed@climate-health.org"
  ezproxy_prefix: "https://proxy.climate-health.org/login?url="
  library_discovery_url: "https://search.climate-health.org/"

disciplines:
  - id: Clinical
    color: "#ff6666"
    venue_patterns:
      - '\blancet\b'
      - 'new england journal of medicine'
      - '\bbmj\b'
    doi_prefixes:
      - "10.1056/"
  - id: Epidemiology
    color: "#2ea8e5"
    split_from: Clinical
    venue_patterns:
      - 'epidemiology'
    split_patterns:
      - 'cohort'
      - 'prevalence'
      - 'incidence'
      - 'heatwave'

screening:
  pre_screen:
    context_terms:
      - 'heatwave\w*'
      - 'ambient temperature'
      - 'cardiovascular'
    mechanism_terms:
      - 'hospitalization'
      - 'mortality'
      - 'thermoregulat\w*'
    exclusion_reason: "no_health_mechanism"
`);

    const cfg = loadLitConfig();
    assert.equal(cfg.project?.name, "Clinical Heatwave Cohort Review");

    // Disciplines: custom venues, DOI prefixes, and split_from/split_patterns
    assert.equal(disciplineFromVenue({ venue: "The Lancet" }), "Clinical");
    assert.equal(disciplineFromVenue({ doi: "10.1056/NEJMoa2024001" }), "Clinical");
    assert.equal(disciplineFromVenue({ venue: "International Journal of Epidemiology" }), "Epidemiology");
    assert.equal(disciplineFromVenue({ venue: "CHI 2025" }), undefined); // hardcoded HCI no longer active
    assert.equal(
      resolveDiscipline({ venue: "The Lancet", title: "Acute myocardial infarction management" }),
      "Clinical"
    );
    assert.equal(
      resolveDiscipline({
        venue: "The Lancet",
        title: "Heatwave exposure and cardiovascular incidence in a national cohort",
      }),
      "Epidemiology"
    );
    assert.equal(splitEducation("Clinical", { title: "A longitudinal cohort of heatwave mortality" }), "Epidemiology");

    // Pre-screen: custom context/mechanism terms and custom exclusion_reason
    const pass = preScreenCandidate(
      "Urban heatwaves and cardiovascular risk",
      "A 10-year multi-city observational cohort study linking extreme heatwave exposure to emergency hospitalization and excess mortality across older adult populations in temperate regions."
    );
    assert.equal(pass.decision, "maybe");
    assert.ok(pass.matched_terms.context.some((t) => t.startsWith("heatwave")));
    assert.ok(pass.matched_terms.mechanism.includes("mortality"));

    const missingMech = preScreenCandidate(
      "Ambient temperature mapping across cities",
      "High-resolution urban heatwave spatial interpolation models were calibrated using satellite surface temperature grids and municipal weather station records across forty metropolitan areas."
    );
    assert.equal(missingMech.decision, "exclude");
    assert.equal(missingMech.reason, "no_health_mechanism");

    const offTopic = preScreenCandidate(
      "ChatGPT and cognitive offloading",
      "Large language models in classroom pedagogy and automated tutoring systems are examined in a semester-long university writing course with undergraduate students."
    );
    assert.equal(offTopic.decision, "exclude");
    assert.equal(offTopic.reason, "off_topic");

    // Project env fallbacks when env vars unset
    const env = loadEnv();
    assert.equal(env.contactEmail, "biomed@climate-health.org");
    assert.equal(env.uoeProxyPrefix, "https://proxy.climate-health.org/login?url=");
    assert.equal(
      makeProxyUrl("https://doi.org/10.1056/NEJMoa1"),
      "https://proxy.climate-health.org/login?url=https%3A%2F%2Fdoi.org%2F10.1056%2FNEJMoa1"
    );

    // Env vars take highest precedence over lit.config.yaml
    process.env.CONTACT_EMAIL = "override@example.edu";
    process.env.UOE_PROXY_PREFIX = "https://env-proxy.example.edu/?u=";
    resetEnvCache();
    const envOverride = loadEnv();
    assert.equal(envOverride.contactEmail, "override@example.edu");
    assert.equal(envOverride.uoeProxyPrefix, "https://env-proxy.example.edu/?u=");
  } finally {
    if (prevEmail === undefined) delete process.env.CONTACT_EMAIL;
    else process.env.CONTACT_EMAIL = prevEmail;
    if (prevProxy === undefined) delete process.env.UOE_PROXY_PREFIX;
    else process.env.UOE_PROXY_PREFIX = prevProxy;
    resetEnvCache();
  }
});

test("3. custom 5-axis rubric with second_wave_alignment and floors parses, floors proximity, and validates ranges", () => {
  clearConfigs();
  writeConfig(`
screening:
  rubric:
    proximity_range: [0, 10]
    criterion_range: [0, 3]
    criteria:
      - id: human_thinking
        required: true
      - id: model_behaviour
        required: true
      - id: lineage_role
        required: true
      - id: setting_closeness
        required: true
      - id: second_wave_alignment
        label: "Second-Wave Alignment"
        short: "SW"
        required: true
        range: [0, 4]
    floors:
      - criterion: second_wave_alignment
        min_value: 3
        min_proximity: 7
`);

  // Floor triggers when second_wave_alignment >= 3 and proximity < 7
  const floored = parseAgentScreen(
    {
      proximity: 4,
      include: 1,
      human_thinking: 2,
      model_behaviour: 2,
      lineage_role: 1,
      setting_closeness: 2,
      second_wave_alignment: 3,
    },
    run
  );
  assert.equal(typeof floored, "object");
  if (typeof floored !== "string") {
    assert.equal(floored.proximity, 7);
    assert.equal(floored.base_proximity, 4);
    assert.equal(floored.second_wave_alignment, 3);
  }

  // Does not overwrite proximity or set base_proximity when already >= min_proximity
  const alreadyHigh = parseAgentScreen(
    {
      proximity: 9,
      include: 1,
      human_thinking: 3,
      model_behaviour: 3,
      lineage_role: 2,
      setting_closeness: 3,
      second_wave_alignment: 4,
    },
    run
  );
  assert.equal(typeof alreadyHigh, "object");
  if (typeof alreadyHigh !== "string") {
    assert.equal(alreadyHigh.proximity, 9);
    assert.equal(alreadyHigh.base_proximity, undefined);
    assert.equal(alreadyHigh.second_wave_alignment, 4);
  }

  // Does not trigger when below min_value
  const belowThreshold = parseAgentScreen(
    {
      proximity: 4,
      include: 0,
      human_thinking: 1,
      model_behaviour: 1,
      lineage_role: 0,
      setting_closeness: 1,
      second_wave_alignment: 2,
    },
    run
  );
  assert.equal(typeof belowThreshold, "object");
  if (typeof belowThreshold !== "string") {
    assert.equal(belowThreshold.proximity, 4);
    assert.equal(belowThreshold.base_proximity, undefined);
  }

  // Rejects out-of-range values
  assert.equal(
    parseAgentScreen(
      {
        proximity: 5,
        include: 1,
        human_thinking: 2,
        model_behaviour: 1,
        lineage_role: 1,
        setting_closeness: 1,
        second_wave_alignment: 5,
      },
      run
    ),
    "second_wave_alignment is not an integer from 0 to 4"
  );
  assert.equal(
    parseAgentScreen(
      {
        proximity: 5,
        include: 1,
        human_thinking: 4,
        model_behaviour: 1,
        lineage_role: 1,
        setting_closeness: 1,
        second_wave_alignment: 2,
      },
      run
    ),
    "human_thinking is not an integer from 0 to 3"
  );
});

test("4. generateStarterConfig presets parse cleanly with loadLitConfig (including research/ fallback)", () => {
  for (const preset of ["generic", "cs-hci-ai"] as const) {
    clearConfigs();
    const yamlText = generateStarterConfig(preset);
    writeConfig(yamlText, preset === "generic" ? "lit.config.yaml" : "research/lit.config.yaml");
    const cfg = loadLitConfig();
    assert.ok(cfg.project?.contact_email);
    assert.ok(Array.isArray(cfg.disciplines) && cfg.disciplines.length > 0);
    assert.ok(cfg.screening?.pre_screen?.context_terms?.length);
    assert.ok(cfg.screening?.rubric?.criteria?.length === 4);
    assert.ok(cfg.zotero?.highlight_palette);
    assert.equal(cfg.pdf?.converter, "pymupdf4llm");
    if (preset === "generic") {
      assert.equal(disciplineFromVenue({ venue: "Journal of Science" }), "Primary");
    } else {
      assert.equal(disciplineFromVenue({ venue: "CHI 2025" }), "HCI");
      assert.equal(disciplineFromVenue({ venue: "EMNLP" }), "NLP");
      assert.equal(
        preScreenCandidate("LLM cognitive offloading", "Overreliance on language model chatbots.").decision,
        "maybe"
      );
    }
  }
});

test("5. invalid regex or malformed YAML in lit.config.yaml produces a clear validation error", () => {
  clearConfigs();
  writeConfig(`
disciplines:
  - id: Broken
    venue_patterns:
      - "[unclosed("
`);
  assert.throws(() => loadLitConfig(), /Invalid regex.*disciplines\[0\]\.venue_patterns\[0\]/);

  clearConfigs();
  writeConfig(`
screening:
  pre_screen:
    context_terms:
      - "(unclosed"
`);
  assert.throws(() => loadLitConfig(), /Invalid regex.*screening\.pre_screen\.context_terms\[0\]/);

  clearConfigs();
  writeConfig("project: [\n  unclosed\n");
  assert.throws(() => loadLitConfig(), /Malformed YAML/);
});

test("6. extractViewerConfig and lit config push upsert documents.lit_config without leaking contact_email or API keys", async () => {
  clearConfigs();
  const prevUrl = process.env.TURSO_DATABASE_URL;
  process.env.TURSO_DATABASE_URL = turso.url;
  resetEnvCache();

  try {
    const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
      const log = console.log;
      const table = console.table;
      console.log = () => {};
      console.table = () => {};
      try {
        return await fn();
      } finally {
        console.log = log;
        console.table = table;
      }
    };

    await quiet(() => runDbMigrate());

    writeConfig(`
project:
  name: "Open Science Review"
  owner_label: "Dr. Chen"
  contact_email: "private-person@example.edu"
  ezproxy_prefix: "https://proxy.example.edu/login?url="
  library_discovery_url: "https://lib.example.edu/search?q={query}"
  default_project_tags:
    - "core"
    - "empirical"
`);

    const cfg = loadLitConfig();
    const extracted = extractViewerConfig({
      ...cfg,
      project: {
        ...cfg.project,
        api_key: "secret-should-never-appear",
      } as typeof cfg.project,
    });
    assert.deepEqual(extracted, {
      projectName: "Open Science Review",
      ownerLabel: "Dr. Chen",
      libraryDiscoveryUrl: "https://lib.example.edu/search?q={query}",
      ezproxyPrefix: "https://proxy.example.edu/login?url=",
      defaultProjectTags: ["core", "empirical"],
    });
    assert.equal("contact_email" in extracted, false);
    assert.equal("api_key" in extracted, false);

    const dryRes = await runConfigPush({ dryRun: true });
    assert.equal(dryRes.pushed, false);
    assert.equal(dryRes.dry_run, true);
    assert.equal(turso.db.prepare("SELECT data FROM documents WHERE key = 'lit_config'").get(), undefined);

    const pushRes = await runConfigPush();
    assert.equal(pushRes.pushed, true);
    assert.deepEqual(pushRes.viewer_config, extracted);

    const row = turso.db
      .prepare("SELECT data, updated_at FROM documents WHERE key = 'lit_config'")
      .get() as { data: string; updated_at: string } | undefined;
    assert.ok(row);
    assert.ok(row.updated_at);
    assert.equal(row.data.includes("private-person@example.edu"), false);
    assert.deepEqual(JSON.parse(row.data), {
      projectName: "Open Science Review",
      ownerLabel: "Dr. Chen",
      libraryDiscoveryUrl: "https://lib.example.edu/search?q={query}",
      ezproxyPrefix: "https://proxy.example.edu/login?url=",
      defaultProjectTags: ["core", "empirical"],
    });

    // Re-running runConfigPush updates the existing row cleanly via ON CONFLICT(key) DO UPDATE
    writeConfig(`
project:
  name: "Open Science Review v2"
  owner_label: "Dr. Chen"
  contact_email: "still-private@example.edu"
  default_project_tags:
    - "reading"
`);
    await runConfigPush();
    const row2 = turso.db
      .prepare("SELECT data FROM documents WHERE key = 'lit_config'")
      .get() as { data: string };
    assert.equal(row2.data.includes("still-private@example.edu"), false);
    assert.deepEqual(JSON.parse(row2.data), {
      projectName: "Open Science Review v2",
      ownerLabel: "Dr. Chen",
      defaultProjectTags: ["reading"],
    });

    // Subsequent `lit db push` leaves DB-only `documents.lit_config` intact (no conflict or deletion)
    await quiet(() => runDbPush());
    const rowAfterDbPush = turso.db
      .prepare("SELECT data FROM documents WHERE key = 'lit_config'")
      .get() as { data: string } | undefined;
    assert.ok(rowAfterDbPush);
    assert.equal(JSON.parse(rowAfterDbPush.data).projectName, "Open Science Review v2");
  } finally {
    if (prevUrl === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = prevUrl;
    resetEnvCache();
  }
});

test("7. loadEnv falls back to TURSO_DB_URL when TURSO_DATABASE_URL is unset", () => {
  const prevPrimary = process.env.TURSO_DATABASE_URL;
  const prevAlias = process.env.TURSO_DB_URL;
  try {
    delete process.env.TURSO_DATABASE_URL;
    process.env.TURSO_DB_URL = "libsql://alias-db.example.turso.io";
    resetEnvCache();
    assert.equal(loadEnv().tursoDatabaseUrl, "libsql://alias-db.example.turso.io");

    process.env.TURSO_DATABASE_URL = "libsql://primary-db.example.turso.io";
    resetEnvCache();
    assert.equal(loadEnv().tursoDatabaseUrl, "libsql://primary-db.example.turso.io");
  } finally {
    if (prevPrimary === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = prevPrimary;
    if (prevAlias === undefined) delete process.env.TURSO_DB_URL;
    else process.env.TURSO_DB_URL = prevAlias;
    resetEnvCache();
  }
});
