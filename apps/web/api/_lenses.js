// Default research lenses (mirrors research/lenses/*.yaml in a corpus repository).
// Overridden when a `lenses` key is stored in the `documents` table.

export const DEFAULT_LENSES = [
  {
    "id": "aied-teaching-relational",
    "name": "AIEd & Sociology of Work — Teachers, Pedagogy & Relational Labour",
    "discipline": "AIEd",
    "thesis_phases": [
      "Phase 1",
      "Phase 3"
    ],
    "target_depth": "core",
    "description": "Teachers using generative AI for their own professional work (lesson planning, differentiation, assessment, reflection), pedagogical content knowledge (PCK/TPACK), connective and relational labour, teacher deskilling/intensification, classroom orchestration, safeguarding/privacy governance, and longitudinal classroom evaluations.\n",
    "venue_targets": [
      "AIED",
      "L@S",
      "LAK",
      "Computers & Education",
      "BJET",
      "Teaching and Teacher Education",
      "ERIC"
    ],
    "seed_queries": [
      "teachers generative AI lesson planning professional judgment agency",
      "teacher AI complementarity classroom orchestration",
      "relational work connective labour emotional labour teaching automation",
      "teacher deskilling intensification prepackaged curriculum technology",
      "longitudinal evaluation generative AI teachers classroom"
    ],
    "counter_hypothesis_queries": [
      "generative AI reduces teacher workload burnout increases student time",
      "teachers positive agency empowerment AI lesson planning support",
      "student tutoring AI guardrails learning gains randomized controlled trial"
    ],
    "inclusion": [
      "Studies centered on teachers (primary/secondary/FE) offloading planning, grading, feedback, or reflective practice.",
      "Foundational theory on teaching as relational/caring work, PCK, reflective practice, and institutional governance/surveillance in schools.",
      "High-rigor student-AI studies ONLY when they establish key mechanisms (e.g., guardrails, metacognitive laziness, unassisted transfer) transferable to teacher professional learning."
    ],
    "exclusion": [
      "Generic student-chatbot tutoring evaluations with no transfer to teacher offloading, metacognitive scaffolding, or relational pedagogy."
    ]
  },
  {
    "id": "cogpsy-metacognition",
    "name": "Cognitive Psychology — Offloading, Metacognition & Skill Formation",
    "discipline": "CogPsy",
    "thesis_phases": [
      "Phase 1",
      "Phase 3"
    ],
    "target_depth": "core",
    "description": "Foundational and GenAI-era cognitive offloading choice, extended/distributed mind, metacognitive monitoring and control, calibration/resolution (meta-d', JoLs), illusions of competence, desirable difficulties, skill decay, and unassisted transfer.\n",
    "venue_targets": [
      "TiCS",
      "JEP:General",
      "Cognition",
      "Memory & Cognition",
      "Psychological Science",
      "Human Factors",
      "PNAS"
    ],
    "seed_queries": [
      "cognitive offloading metacognitive value-based decision",
      "metacognitive calibration illusion of competence generative AI",
      "AI assistance skill decay deskilling unassisted transfer",
      "desirable difficulties productive struggle generative AI",
      "automation bias complacency out-of-the-loop human factors"
    ],
    "counter_hypothesis_queries": [
      "saving-enhanced memory cognitive offloading frees working memory benefits",
      "cognitive offloading improves performance complex tasks strategic",
      "null effect AI deskilling skill retention replication"
    ],
    "inclusion": [
      "Primary cognitive/experimental theory, psychometric calibration measures, or longitudinal retention/transfer experiments.",
      "Classic human factors literature on automation misuse, trust calibration, and skill atrophy."
    ],
    "exclusion": [
      "Pop-neuroscience or speculative essays without empirical data, clear theoretical contribution, or measurement framework."
    ]
  },
  {
    "id": "hci-offloading-reliance",
    "name": "HCI — Offloading, Appropriate Reliance & Reflective Interfaces",
    "discipline": "HCI",
    "thesis_phases": [
      "Phase 1",
      "Phase 2",
      "Phase 3"
    ],
    "target_depth": "core",
    "description": "Human-AI decision-making, appropriate reliance, cognitive forcing functions, provocations, delegation archetypes, agent harnesses, attribution/authorship, and reflective/co-design interfaces for knowledge workers.\n",
    "venue_targets": [
      "CHI",
      "DIS",
      "CSCW",
      "UIST",
      "IUI",
      "TOCHI"
    ],
    "seed_queries": [
      "cognitive forcing functions overreliance AI",
      "appropriate reliance generative AI knowledge work",
      "metacognitive support agents human-AI co-creation",
      "delegation archetypes authorship AI memory gap",
      "reflective informatics human-AI interaction"
    ],
    "counter_hypothesis_queries": [
      "cognitive forcing functions user burden abandonment workload",
      "AI explanations fail complementary performance verifiability",
      "generative AI productivity benefits reduced cognitive load workers"
    ],
    "inclusion": [
      "Empirical studies, design methods, or conceptual frameworks on delegation, reliance, metacognitive friction, or authorship with AI/GenAI.",
      "Qualitative or mixed-method workplace studies of knowledge/relational workers negotiating AI boundaries."
    ],
    "exclusion": [
      "Pure usability evaluations of single consumer apps with no reliance, agency, or metacognitive construct.",
      "Purely algorithmic XAI saliency methods without human evaluation."
    ]
  },
  {
    "id": "nlp-behavior-alignment",
    "name": "NLP — Clarification, Sycophancy, Uncertainty & Positive Alignment",
    "discipline": "NLP",
    "thesis_phases": [
      "Phase 2"
    ],
    "target_depth": "core",
    "description": "Model-level and harness-level behavioral levers: underspecification and proactive clarification, selective abstention, sycophancy and selective pushback, calibrated epistemic uncertainty, multi-turn collaborative post-training, activation steering, and positive/bidirectional alignment.\n",
    "venue_targets": [
      "ACL",
      "EMNLP",
      "NAACL",
      "NeurIPS",
      "ICLR",
      "COLM",
      "TMLR",
      "TACL"
    ],
    "seed_queries": [
      "underspecified prompts clarifying questions LLM",
      "sycophancy RLHF selective pushback language models",
      "abstention selective prediction LLM uncertainty calibration",
      "bidirectional human-AI alignment positive alignment autonomy",
      "multi-turn collaborative post-training DPO user agency"
    ],
    "counter_hypothesis_queries": [
      "clarifying questions degrade LLM accuracy user annoyance latency",
      "abstention refusal over-cautiousness helpfulness trade-off LLM",
      "static NLP benchmarks fail predict human-AI interaction outcomes"
    ],
    "inclusion": [
      "Behavioral specifications, post-training (RLHF/DPO/RL), steering, or multi-turn evaluation targeting clarification, anti-sycophancy, uncertainty, or user agency.",
      "Foundational pragmatics/grounding (e.g., Clark & Brennan, RSA) connecting ambiguity to human-AI dialogue."
    ],
    "exclusion": [
      "Pure pretraining architecture, efficiency, or static QA accuracy benchmarks unrelated to uncertainty, ambiguity, sycophancy, or human-in-the-loop interaction."
    ]
  },
  {
    "id": "tft-sensemaking-interfaces",
    "name": "HCI — Tools for Thought, Sensemaking & Malleable Interfaces",
    "discipline": "HCI",
    "thesis_phases": [
      "Phase 2",
      "Phase 3"
    ],
    "target_depth": "supporting",
    "description": "The Tools for Thought lineage (augmenting intellect, cognitive artifacts, partners in cognition), sensemaking and ways of thinking, direct manipulation, mixed-initiative and malleable or end-user built software, and recent LLM-era sensemaking, scholarly synthesis and generative UI systems.\n",
    "venue_targets": [
      "CHI",
      "UIST",
      "CSCW",
      "DIS",
      "IUI",
      "TOCHI"
    ],
    "seed_queries": [
      "generative UI malleable interfaces end-user tool building LLM HCI",
      "scholarly sensemaking literature exploration synthesis citations LLM HCI",
      "generative AI exploration acceleration expertise software design policy entrepreneurship"
    ],
    "counter_hypothesis_queries": [
      "malleable software end-user programming adoption failure cognitive overhead tools for thought"
    ],
    "inclusion": [
      "Foundational theory or empirical and design work on tools that augment, scaffold or reshape human thinking and sensemaking.",
      "Systems and studies of LLM-era interfaces beyond turn-based chat (sensemaking canvases, malleable tools, scholarly synthesis)."
    ],
    "exclusion": [
      "Pure systems or benchmark papers with no account of human thinking, sensemaking or use."
    ]
  }
];
