// Venue prestige tiers (src/utils/venueTier.ts). No browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesTierFilter, normalizeVenueName, parseTierKeys, tierKeyOf, venueTierOf } from "../src/utils/venueTier.ts";

const tier = (v: string) => venueTierOf(v)?.tier ?? null;

test("conference spellings fold into one canonical venue with a rubric tier", () => {
  assert.equal(tier("CHI Conference on Human Factors in Computing Systems"), 1);
  assert.equal(tier("Proceedings of the 2025 CHI Conference on Human Factors in Computing Systems"), 1);
  assert.equal(tier("CHI '26"), 1);
  assert.equal(tier("International Conference on Learning Representations"), 1);
  assert.equal(tier("Proceedings of the 62nd Annual Meeting of the Association for Computational Linguistics (Volume 1: Long Papers)"), 1);
  assert.equal(tier("Proceedings of the conference - Association for Computational Linguistics. Meeting"), 1);
  assert.equal(tier("ACL 2023"), 1);
  assert.equal(tier("Conference on Empirical Methods in Natural Language Processing (EMNLP)"), 1);
  assert.equal(tier("EMNLP 2025 (ACL)"), 1);
  assert.equal(tier("Proceedings of the 2024 Conference of the North American Chapter of the Association for Computational Linguistics: Human Language Technologies (Volume 1: Long Papers)"), 1);
  assert.equal(tier("ACM Conference on Fairness, Accountability, and Transparency (FAccT)"), 1);
  assert.equal(tier("Conference on Fairness, Accountability and Transparency"), 1);
  assert.equal(tier("FAT* 2019 (ACM)"), 1);
  assert.equal(tier("ACM International Conference on Intelligent User Interfaces (IUI)"), 2);
  assert.equal(tier("DIS '26"), 1);
  assert.equal(tier("Proceedings of the AAAI/ACM Conference on AI, Ethics, and Society"), 1);
  assert.equal(tier("International Conference on Artificial Intelligence in Education"), 1);
  assert.equal(tier("ACM Conference on Learning @ Scale (L@S)"), 2);
  assert.equal(tier("Annual Meeting of the Cognitive Science Society"), 2);
  assert.equal(tier("International Computing Education Research Workshop"), 1);
  const t = venueTierOf("ACM Symposium on User Interface Software and Technology (UIST)");
  assert.deepEqual(t && { source: t.source, matched: t.matched }, { source: "field", matched: "UIST" });
});

test("side tracks get their own tier, workshops and preprints none", () => {
  assert.equal(tier("Findings of the Association for Computational Linguistics: EMNLP 2024"), 2);
  assert.equal(tier("Findings of the Association for Computational Linguistics: ACL (Findings of ACL)"), 2);
  assert.equal(venueTierOf("Findings of EMNLP 2023")?.matched, "Findings of ACL / EMNLP / NAACL / EACL");
  assert.equal(tier("CHI Conference Extended Abstracts on Human Factors in Computing Systems (CHI EA)"), 3);
  assert.equal(tier("CHI Extended Abstracts"), 3);
  assert.equal(tier("Proceedings of the 2023 Conference on Empirical Methods in Natural Language Processing: System Demonstrations"), 3);
  assert.equal(tier("Companion Publication of the 2024 ACM Designing Interactive Systems Conference"), null);
  assert.equal(tier("Proceedings of the Third Workshop on Intelligent and Interactive Writing Assistants"), null);
  assert.equal(tier("Proceedings of the 62nd Annual Meeting of the Association for Computational Linguistics (Volume 4: Student Research Workshop)"), null);
  assert.equal(tier("arXiv"), null);
  assert.equal(tier(""), null);
  assert.equal(tier("Some Journal Nobody Has Heard Of"), null);
});

test("journals: rubric rating first, SJR for the rest, megajournals none", () => {
  assert.equal(venueTierOf("Computers & Education")?.source, "field");
  assert.equal(tier("Computers & Education"), 1);
  assert.equal(tier("ACM Trans. Comput.-Hum. Interact."), 1);
  assert.equal(tier("ACM TOCHI"), 1);
  assert.equal(tier("Transactions of the Association for Computational Linguistics"), 1);
  assert.equal(tier("Proc. ACM Hum.-Comput. Interact."), 1);
  assert.equal(tier("Nature Human Behaviour"), 1);
  assert.equal(tier("Frontiers in Psychology"), 3);
  assert.equal(tier("Transactions on Machine Learning Research"), 2);
  assert.equal(tier("International Journal of Artificial Intelligence in Education"), 1);
  assert.equal(tier("Education and Information Technologies : Official Journal of the IFIP technical committee on Education"), 3);
  assert.equal(tier("IEEE Access"), null);
  assert.equal(tier("Sustainability"), null);
  assert.equal(venueTierOf("Erkenntnis")?.source, "SJR");
  assert.equal(tier("Proceedings of the 18th Conference of the European Chapter of the Association for Computational Linguistics (Volume 1: Long Papers)"), 1);
  assert.equal(tier("International Conference on Computational Linguistics"), 2);
});

test("normalisation and filters", () => {
  assert.equal(normalizeVenueName("The Journal of Experimental Psychology: General"), "journal of experimental psychology general");
  assert.equal(tierKeyOf("arXiv"), "none");
  assert.equal(tierKeyOf("CHI '25"), "1");
  assert.equal(matchesTierFilter("arXiv", new Set()), true);
  assert.equal(matchesTierFilter("arXiv", parseTierKeys("1,2")), false);
  assert.equal(matchesTierFilter("CHI '25", parseTierKeys("1,bogus")), true);
  assert.deepEqual([...parseTierKeys("none,3,x")], ["none", "3"]);
});
