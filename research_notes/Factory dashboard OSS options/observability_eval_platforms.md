# Open-source LLM observability and evaluation platforms as dashboard candidates for the factory

Research date: 2026-11-17. Scope: free and open-source self-hosted options only.

How to read the evidence:
- "Fetched" means the page was read this session. Claims without that tag came from search snippets or third-party pages. Treat those as unverified.
- Star counts are as shown on each GitHub page when fetched. Release and last-commit dates were not captured for most repos, so activity is a gap.
- Codes used in the matrix: **N** = NATIVE (the platform has it), **P** = PLUGGABLE (API, SDK or embed route), **B** = BUILDABLE-ONLY (we write it), **X** = N/A, **?** = not verified, **N?** = native per docs, but open-source availability not confirmed.

Candidate abbreviations: LF = Langfuse, PX = Arize Phoenix, OP = Opik, LM = Laminar, ML = MLflow, LW = LangWatch, OL = OpenLIT, AG = Agenta, PF = Promptfoo, LU = Lunary, HE = Helicone, OLM = OpenLLMetry (Traceloop).

## Key Question 1: Which screens can each platform cover?

### Takeaway
Five platforms cover the data screens (Runs, Scorers, Benchmarks) natively: Langfuse, Phoenix, Opik, Laminar and LangWatch. Only Langfuse and Laminar document a native Inbox (annotation or labeling queues) in open-source form. No platform covers Self-improvement, so that screen is BUILDABLE-ONLY everywhere. New Chat, MCPs and apps, Secrets, Factory definition, Settings and Current user are N/A for every platform, because they belong to our factory, not to an observability tool.

### Screen matrix

| Screen | LF | PX | OP | LM | ML | LW | OL | AG | PF | LU | HE | OLM |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| New Chat | X | X | X | X | X | X | X | X | X | X | X | X |
| Inbox | N | P | N? | N | B | ? | B | ? | B | ? | ? | X |
| Runs | N | N | N | N | N | N | N | N | P | N | N? | X |
| MCPs and apps | X | X | X | X | X | X | X | X | X | X | X | X |
| Secrets | X | X | X | X | X | X | X | X | X | X | X | X |
| Agents | P | P | P | P | P | P | P | N | X | P | P | X |
| Automations | P | X | P | P | X | X | P | X | X | X | X | X |
| Scorers | N | N? | N | N | N | N | N | ? | N | ? | ? | X |
| Self-improvement | B | B | B | B | B | B | B | B | B | B | B | X |
| Benchmarks | N | N | N | N | ? | N | P | ? | N | ? | ? | X |
| Factory definition | X | X | X | X | X | X | X | X | X | X | X | X |
| Settings | X | X | X | X | X | X | X | X | X | X | X | X |
| Current user (bottom-left) | X | X | X | X | X | X | X | X | X | X | X | X |

Notes on the matrix:
- **Runs** means a list of traces or runs, with sessions or threads where the platform has them.
- **Agents** means grouping or filtering runs by agent name. Only Agenta has an agent registry (N). For every other platform, grouping by a tag or metadata key is PLUGGABLE.
- **Automations** means alerts or rules that act on data. It does not mean a trigger engine for the factory. SuperPlane already owns that job.
- **Self-improvement** is B everywhere. Every platform exposes scores and traces through an API, so the scorer-to-PR loop can be built on top of any of them.

### Evidence for the non-X cells

**Langfuse (LF)**
- Inbox N: annotation queues with a score config, populated from spans, datasets or SQL, and manageable by API ([Annotation queues](https://langfuse.com/docs/evaluation/evaluation-methods/annotation-queues), fetched). Annotation queues are not in the Enterprise list on the [license-key page](https://langfuse.com/self-hosting/license-key) (fetched).
- Scorers N: LLM-as-a-Judge, custom scores through API and SDK ([Evaluation overview](https://langfuse.com/docs/evaluation/overview), fetched).
- Benchmarks N: datasets and experiments via SDK, with CI/CD gates ([Evaluation overview](https://langfuse.com/docs/evaluation/overview), fetched).
- Runs N: traces and sessions over OTLP ([OpenTelemetry integration](https://langfuse.com/integrations/native/opentelemetry), fetched).
- Automations P: alerts are listed for both tiers on the [pricing page](https://langfuse.com/pricing-self-host) (fetched). This is a summary of the page's version note, so check it on a live instance.

**Phoenix (PX)**
- Runs N and Benchmarks N: datasets, experiments, tracing ([Phoenix README](https://github.com/Arize-ai/phoenix), fetched).
- Scorers N?: annotations through an API and a UI, with annotator types Human, LLM and Code ([Annotations concept](https://arize.com/docs/phoenix/tracing/concepts-tracing/concepts-annotations), fetched; [annotator types](https://phoenix.arize.com/docs/ax/evaluate/human-review.md), search snippet from Arize AX docs).
- Inbox P: reviewers can annotate traces through the UI, and automated feedback goes in through the API ([Annotations concept](https://arize.com/docs/phoenix/tracing/concepts-tracing/concepts-annotations), fetched). Queue objects are documented only for Arize AX ([Annotation queues](https://arize.com/docs/ax/evaluate/annotation-queues), search snippet). Open-source queues are unconfirmed.

**Opik (OP)**
- Runs N: traces and threads ([Annotation queues](https://www.comet.com/docs/opik/evaluation/annotation_queues), fetched).
- Inbox N?: annotation queues for traces and threads, with feedback scores, annotator counts, lock timeouts and automation rules ([Annotation queues](https://www.comet.com/docs/opik/evaluation/annotation_queues), fetched). The October 2026 [changelog](https://www.comet.com/docs/opik/changelog/2026/10/5.md) adds a queues column to the Traces and Threads tables (search snippet). The open-source edition is not named on the page.
- Scorers N: feedback scores, LLM-as-judge, code metrics ([Opik README](https://github.com/comet-ml/opik), fetched).
- Benchmarks N: datasets, experiments ([Opik README](https://github.com/comet-ml/opik), fetched).
- Automations P: queue automation adds items when feedback scores match conditions ([Annotation queues](https://www.comet.com/docs/opik/evaluation/annotation_queues), fetched).

**Laminar (LM)**
- Runs N: tracing SDK over OpenTelemetry ([Laminar README](https://github.com/lmnr-ai/lmnr), fetched).
- Inbox N: "Labeling queues" has a check mark in the OSS column of the feature table ([Self-hosting overview](https://laminar.sh/docs/self-hosting/overview.md), fetched). The queue workflow is documented in [Queues quickstart](https://laminar.sh/docs/queues/quickstart.md) (fetched).
- Scorers N and Benchmarks N: evaluations, datasets, and comparing runs ([Evaluations introduction](https://laminar.sh/docs/evaluations/introduction.md), [Datasets](https://laminar.sh/docs/datasets/introduction.md), [Comparing runs](https://laminar.sh/docs/evaluations/comparing-runs.md); fetched via the [docs index](https://laminar.sh/docs/llms.txt)).
- Agents P: agent evaluations scored on trajectories ([Agent evaluations](https://laminar.sh/docs/agent-evaluations/introduction.md), via the docs index).
- Automations P, license-gated: signals and email or Slack alerts need an enterprise license key ([Self-hosting overview](https://laminar.sh/docs/self-hosting/overview.md), fetched).

**MLflow (ML)**
- Runs N: tracing built on OpenTelemetry ([GenAI tracing](https://mlflow.org/docs/latest/genai/tracing/), fetched).
- Scorers N: 50+ built-in metrics and LLM judges ([MLflow README](https://github.com/mlflow/mlflow), fetched).
- Inbox B: labeling sessions and the Review App are documented as Databricks-only. The [mlflow.genai.labeling API page for 3.3.2](https://mlflow.org/docs/3.3.2/api_reference/_modules/mlflow/genai/labeling.html) says this needs `mlflow[databricks]`. That page may be outdated.
- Benchmarks ?: datasets were not verified in OSS docs.

**LangWatch (LW)**
- Runs N: traces stored in ClickHouse. The Compose stack includes ClickHouse for trace and analytics storage ([Open-source page](https://langwatch.ai/docs/self-hosting/open-source), fetched).
- Scorers N: evaluations and a `langevals` service ([LangWatch README](https://github.com/langwatch/langwatch), fetched; [Open-source page](https://langwatch.ai/docs/self-hosting/open-source), fetched).
- Benchmarks N: "Create simulation tests for evaluating or benchmarking your agents" ([LangWatch README](https://github.com/langwatch/langwatch), fetched).
- Inbox ?: the architecture diagram has an "Annotation Processing" step, but no queue documentation was found (search snippet).

**OpenLIT (OL)**
- Runs N: OTLP receiver writes to ClickHouse and feeds the dashboard ([OpenLIT README](https://github.com/openlit/openlit), fetched).
- Scorers N: LLM-as-judge, programmatic and human-feedback evaluations, with CI gates ([OpenLIT README](https://github.com/openlit/openlit), fetched).
- Benchmarks P: offline evaluations as CI gates ([OpenLIT README](https://github.com/openlit/openlit), fetched). Datasets were not described.
- Inbox B: "human feedback" appears only as an evaluation method. No annotation queue is described ([OpenLIT README](https://github.com/openlit/openlit), fetched).

**Agenta (AG)**
- Agents N: each agent's configuration, versions and changes are tracked ([Agenta README](https://github.com/Agenta-AI/agenta), fetched).
- Runs N: "Inspect every model and tool call" ([Agenta docs](https://agenta.ai/docs/), fetched).
- Inbox, Scorers, Benchmarks: ? (not verified; the intro page does not describe them).

**Promptfoo (PF)**
- Benchmarks N: an eval runner with a CLI, and a local viewer through `promptfoo view` ([Promptfoo README](https://github.com/promptfoo/promptfoo), fetched; [Web UI docs](https://www.promptfoo.dev/docs/usage/web-ui), search snippet).
- Scorers N: evals defined as declarative configs ([Promptfoo README](https://github.com/promptfoo/promptfoo), fetched).
- Runs P: eval results only. Promptfoo does not ingest OTLP traces.
- Inbox B: no human review workflow is documented.

**Lunary (LU)**
- Runs N: tracks LLM calls, conversations and feedback (search snippet only, [FutureAGI-type comparison pages](https://www.developersdigest.tech/llm-observability/lunary)). The GitHub repo URL returned 404 when fetched. Other Lunary cells are ?.

**Helicone (HE)**
- Runs N?: logs stored in ClickHouse and MinIO ([Helicone README](https://github.com/Helicone/helicone), fetched). The repo is in maintenance mode (see Key Question 5).

**OpenLLMetry (OLM)**
- SDK and instrumentation only. It has no UI or backend of its own ([OpenLLMetry README](https://github.com/traceloop/openllmetry), fetched).

### Inferences
- Phoenix covers Runs, Scorers and Benchmarks in one service. Its Inbox is only partly native.
- Langfuse covers all five data screens natively, including the Inbox. It needs more infrastructure than Phoenix.
- Laminar covers the same five data screens, with a native labeling queue in OSS, and it needs fewer services than Langfuse.
- Opik has the most native features on paper, but its open-source stack is the heaviest of the group.
- Self-improvement is the screen that our factory must build in every case.

### Gaps
- Opik: whether annotation queues are fully available in the open-source build. The page does not say.
- Phoenix: whether annotation queues ship in open-source Phoenix. The queue docs found cover Arize AX only.
- MLflow: whether datasets and a review UI work in open-source MLflow. The labeling docs are Databricks-only.
- LangWatch, Agenta, Lunary, Helicone: Inbox and Benchmarks docs were not found or not fetched.

## Key Question 2: Which platform has the smallest self-host footprint while covering Runs, Scorers, Benchmarks and Self-improvement data?

### Takeaway
Phoenix has the smallest footprint: one container, with SQLite by default and Postgres as an option. Langfuse and Laminar are the next smallest, each with Postgres, ClickHouse and one or two more services. Opik is the heaviest.

### Cited Findings

| Platform | Services for a basic self-host | Source |
|---|---|---|
| Phoenix | One container (`arizephoenix/phoenix`). SQLite by default, `PHOENIX_SQL_DATABASE_URL` for Postgres. Ports 6006 (UI and OTLP HTTP) and 4317 (gRPC). | [Phoenix configuration](https://www.arize.com/docs/phoenix/self-hosting/configuration.md) (fetched); [Docker image](https://www.arize.com/docs/phoenix/self-hosting/configuration.md) (fetched) |
| Langfuse | Web and worker containers, Postgres, ClickHouse, Redis or Valkey, and S3-compatible blob storage. Docker Compose is a single VM with no high availability. Helm is recommended for production. | [Langfuse self-hosting](https://langfuse.com/self-hosting) (fetched) |
| Laminar | Compose: frontend, app server, Postgres, ClickHouse and Quickwit. The full variant adds RabbitMQ. Helm adds Redis and a processing consumer. | [Laminar self-hosting overview](https://laminar.sh/docs/self-hosting/overview.md) and [Docker Compose](https://laminar.sh/docs/self-hosting/docker-compose.md) (fetched) |
| LangWatch | Compose: app, workers, langwatch_nlp, langevals, Postgres, Redis and ClickHouse. The sizing page lists 4 CPU and 16 GB RAM. The Compose prerequisites list 8 GB RAM. The docs conflict. | [Open-source page](https://langwatch.ai/docs/self-hosting/open-source) (fetched); [Sizing and scaling](https://langwatch.ai/docs/self-hosting/configuration/sizing-and-scaling) (search snippet) |
| Opik | Compose: MySQL, Redis, ClickHouse, ZooKeeper, MinIO (plus its init and mc helpers), backend, python-backend and frontend. That is about 11 containers, plus optional guardrails, Jaeger and an OTel collector. | [Opik Compose file](https://raw.githubusercontent.com/comet-ml/opik/main/deployment/docker-compose/docker-compose.yaml) (fetched) |
| OpenLIT | ClickHouse, plus the OpenLIT server with its OTLP receiver. No collector or Grafana is bundled. | [OpenLIT README](https://github.com/openlit/openlit) (fetched) |
| Lunary | Compose: backend, frontend, enrichers, ml and autoheal. Compose is Enterprise-only (see Key Question 5). | [Lunary Docker Compose](https://docs.lunary.ai/more/self-hosting/docker-compose) (fetched) |
| Helicone | Six components: Supabase (Postgres), ClickHouse, MinIO, Jawn, Web and Worker. | [Helicone README](https://github.com/Helicone/helicone) (fetched) |
| Promptfoo | No server needed for the CLI. The optional self-hosted server uses SQLite, is not recommended for production, and has no built-in auth. | [Promptfoo self-hosting](https://promptfoo.dev/docs/usage/self-hosting) (search snippet) |
| MLflow | Started with `uvx mlflow server`. The backend database was not verified. | [MLflow GenAI tracing](https://mlflow.org/docs/latest/genai/tracing/) (fetched) |

### Inferences
- Phoenix is the smallest option that still covers Runs, Scorers and Benchmarks natively. This is an inference from the feature docs above.
- Langfuse needs ClickHouse no matter what. Our factory already runs Postgres, so Langfuse's Postgres could likely share the existing server with a separate database. This is an inference, not verified.
- Opik's infrastructure is too heavy for a single-factory deployment that must not be overengineered.

### Gaps
- Official resource requirements for Langfuse, Phoenix and Laminar were not found.
- The LangWatch Docker requirements conflict between two pages.

## Key Question 3: Can the platform take run_id-tagged OTLP spans and link a trace to a GitHub issue or PR?

### Takeaway
Four platforms have verified OTLP ingest with a stated endpoint: Langfuse, Phoenix, Opik and OpenLIT. Laminar has an OTLP ingest API. Each can carry a run_id as a span attribute or trace metadata. None documents a native link to a GitHub issue or PR, so that link must be stored in our run record and rendered by our dashboard.

### Cited Findings

| Platform | OTLP ingest | Endpoint and auth (as documented) | run_id or external link |
|---|---|---|---|
| Langfuse | Yes, HTTP only (gRPC not supported yet) | `/api/public/otel` (v3.22.0 or later). Use `/v1/traces` for traces only. HTTP Basic auth with public and secret keys. Send the header `x-langfuse-ingestion-version=4` to avoid a 10-minute delay. ([OpenTelemetry integration](https://langfuse.com/integrations/native/opentelemetry), fetched) | Set `langfuse.trace.metadata.run_id` and `langfuse.trace.metadata.<key>` for issue or PR URLs. Top-level metadata keys become filterable. Unmapped attributes are stored but not filterable. A custom trace ID is not documented. Langfuse needs a root span to create a trace. |
| Phoenix | Yes: HTTP `/v1/traces` on port 6006, and gRPC on 4317 ([Phoenix configuration](https://www.arize.com/docs/phoenix/self-hosting/configuration.md), fetched) | Python `register()` defaults to gRPC on self-hosted servers and can drop spans. Pass `protocol="http/protobuf"` ([Setup using Phoenix OTEL](https://docs.arize.com/phoenix/tracing/how-to-tracing/setup-tracing/setup-using-phoenix-otel), search snippet) | Span attributes can carry run_id. Filtering by custom attributes was not verified. |
| Opik | Yes: `/api/v1/private/otel/v1/traces`. Self-hosted instances use the same path on their own host. Traces only ([Opik OpenTelemetry](https://www.comet.com/docs/opik/integrations/opentelemetry), search snippet) | Cloud headers include `Authorization` and `Comet-Workspace`. Self-host headers were not verified. | Not verified |
| Laminar | Ingest API for OTel traces exists ([Ingest OpenTelemetry traces](https://laminar.sh/docs/api-reference/ingestion/ingest-opentelemetry-traces.md), via the docs index). SDK ports are 8000 (HTTP) and 8001 (gRPC) ([Docker Compose](https://laminar.sh/docs/self-hosting/docker-compose.md), fetched). | The OTLP path was not stated on the fetched pages. | Not verified |
| OpenLIT | Yes: OTLP on 4317 (gRPC) and 4318 (HTTP). Traces follow `gen_ai.*` semantic conventions ([OpenLIT README](https://github.com/openlit/openlit), fetched). | Not verified | Not verified |
| MLflow | Built on OpenTelemetry. The OTLP endpoint was not verified. ([GenAI tracing](https://mlflow.org/docs/latest/genai/tracing/), fetched) | Not verified | Not verified |
| LangWatch | An OpenTelemetry integration guide exists. The endpoint was not verified. ([LangWatch README](https://github.com/langwatch/langwatch), fetched) | Not verified | Not verified |
| OpenLLMetry | Produces OTel data. Its supported destinations include Laminar but not Langfuse, Phoenix or Opik ([OpenLLMetry README](https://github.com/traceloop/openllmetry), fetched). | Not applicable | Not applicable |

### Inferences
- Use the Langfuse-style trace metadata keys for run_id and the GitHub issue and PR URLs. They are the only mapping verified as filterable.
- Keep the factory's run record as the source of truth. Store the platform's trace ID or URL there. Then the dashboard can link each run to its trace in both directions.
- If the same run_id must work on all candidates, it should go in span attributes, since every platform accepts those.

### Gaps
- Whether Langfuse lets us set a custom trace ID. The docs do not say, so the trace link must come from the SDK response.
- Phoenix's and Opik's rules for filtering on custom span attributes.
- The OTLP endpoints for Laminar, MLflow and LangWatch.

## Key Question 4: Can annotation or review queues serve as the Inbox?

### Takeaway
Langfuse and Laminar have queues that are native to the open-source edition. Opik has queues in its docs, but open-source availability is not stated. Phoenix has annotations through its API and UI, but queue objects are documented for Arize AX only. MLflow's labeling sessions are documented as Databricks-only. For the rest, the Inbox must be built on a feedback or annotation API.

### Cited Findings
- **Langfuse:** Annotation queues take items from spans, datasets or SQL results. Each queue needs a score config. Reviewers score on an "Annotate" card, and queues can be managed by API ([Annotation queues](https://langfuse.com/docs/evaluation/evaluation-methods/annotation-queues), fetched). The license-key page does not list annotation queues among the Enterprise features ([License key](https://langfuse.com/self-hosting/license-key), fetched).
- **Laminar:** Labeling queues have a check mark in the OSS column of the feature table ([Self-hosting overview](https://laminar.sh/docs/self-hosting/overview.md), fetched). Items come from spans, datasets or SQL. Multiple people can label in parallel. There is a POST API with an `idempotencyKey` ([Queues quickstart](https://laminar.sh/docs/queues/quickstart.md), fetched).
- **Opik:** Queues support traces or threads, feedback scores, multiple annotators, lock timeouts and automation rules. The page does not say whether the open-source build includes them ([Annotation queues](https://www.comet.com/docs/opik/evaluation/annotation_queues), fetched).
- **Phoenix:** Annotations are logged through a UI and an API. The UI has hotkeys, and the API handles automated feedback at scale ([Annotations concept](https://arize.com/docs/phoenix/tracing/concepts-tracing/concepts-annotations), fetched). Queue objects and their API are documented for Arize AX ([Annotation queues](https://arize.com/docs/ax/evaluate/annotation-queues), search snippet).
- **MLflow:** Labeling sessions are MLflow runs that hold traces for expert review. The API page says they need the Databricks package ([MLflow labeling API 3.3.2](https://mlflow.org/docs/3.3.2/api_reference/_modules/mlflow/genai/labeling.html), fetched).
- **OpenLIT:** Human feedback is an evaluation method only. No queue is described ([OpenLIT README](https://github.com/openlit/openlit), fetched).
- **Promptfoo, Helicone, Lunary, Agenta, LangWatch:** No queue was found in the docs read. Lunary's search snippet mentions feedback, which was not verified.

### Inferences
- The lowest-effort Inbox is Langfuse or Laminar, since both queue features are native and documented as open source.
- With Phoenix, we would build the Inbox ourselves on the annotations API. The queue screen would be BUILDABLE.

### Gaps
- Whether Opik's queues work in the open-source build.
- Whether Phoenix's queues work in the open-source build.
- Whether Laminar's queues work on a self-hosted instance in practice. The feature table says yes, but this was not tested.

## Key Question 5: Licence, paywalls, auth and SSO in the open-source edition, stars and activity

### Takeaway
Langfuse (MIT), Opik, Phoenix (ELv2), Laminar, MLflow, OpenLIT and Agenta are usable without a licence key. Phoenix's ELv2 licence needs legal review. LangWatch, Laminar and OpenLIT gate parts of their feature sets behind enterprise keys. Lunary's self-hosted Compose and Helm setups require an Enterprise edition, so it fails the free and open-source requirement. Helicone is in maintenance mode after its acquisition. Promptfoo's OpenAI acquisition was announced but was still pending in the blog post.

### Cited Findings

**Licence and paywall, per platform**
- **Langfuse:** MIT, except the `ee/` folders. "All core Langfuse features and APIs are available in Langfuse OSS (MIT licensed) without any limits" ([License key](https://langfuse.com/self-hosting/license-key), fetched). Enterprise-only items: project-level RBAC, protected prompt labels, data retention, audit logs, server-side data masking, UI customization, organization creators, org management API and SCIM, instance management API, external media storage, and IAM role authentication for S3 ([License key](https://langfuse.com/self-hosting/license-key), fetched). The [pricing page](https://langfuse.com/pricing-self-host) lists "Enterprise SSO (e.g. Okta, EntraID)" and "SSO enforcement" in the Open Source column. That conflicts with the rest of the page, so verify it on a live instance. Stars: 37.5k. ([GitHub](https://github.com/langfuse/langfuse), fetched.)
- **Phoenix:** "This software is licensed under the terms of the Elastic License 2.0 (ELv2)" ([Phoenix README](https://github.com/Arize-ai/phoenix), fetched). The docs say "Phoenix is free to self-host with no feature limitations" ([Phoenix self-hosting](https://arize.com/docs/phoenix/self-hosting), fetched). ELv2 is not an OSI open-source licence. It also restricts offering the software as a managed service. That reading is from general knowledge of ELv2, not from the licence text in this session. Stars: 12.3k.
- **Opik:** Apache-2.0 ([Opik FAQ and README](https://github.com/comet-ml/opik), fetched). No feature is named as enterprise-only. Managed deployments are sold by Comet ([Local deployment](https://www.comet.com/docs/opik/self-host/local_deployment), fetched). Stars: 23.4k.
- **Laminar:** Apache-2.0 ([Laminar README](https://github.com/lmnr-ai/lmnr), fetched). Signals, signal event clusters and email or Slack alerts need an enterprise licence key, `LMNR_LICENSE_KEY` ([Self-hosting overview](https://laminar.sh/docs/self-hosting/overview.md), fetched). Stars: 3.5k.
- **MLflow:** Apache-2.0 ([MLflow README](https://github.com/mlflow/mlflow), fetched). Stars: 28.9k.
- **LangWatch:** Apache 2.0 for the core. Code under `enterprise/` is under the Enterprise licence. "The Apache 2.0 floor covers commercial use" ([Licensing](https://langwatch.ai/docs/self-hosting/licensing), fetched). Enterprise-only: SSO, RBAC with custom roles, SCIM, audit logs, gateway webhooks, AI governance, extended retention, and support ([Licensing](https://langwatch.ai/docs/self-hosting/licensing), fetched). Another LangWatch page says SSO works without a key in email mode, so check this before relying on it. Stars: 5.0k.
- **OpenLIT:** Apache-2.0. "Self-hosted OpenLIT is free under Apache 2.0, with no license key and no per-trace fee." Enterprise adds custom roles, audit logs and alerts ([OpenLIT README](https://github.com/openlit/openlit), fetched). Stars: 3.1k.
- **Agenta:** MIT ([Agenta docs](https://agenta.ai/docs/), fetched). The intro page says RBAC and SSO are available in the community version. Stars: 4.9k.
- **Promptfoo:** MIT ([Promptfoo README](https://github.com/promptfoo/promptfoo), fetched). The open-source self-hosted server is not recommended for production, uses SQLite, and has no built-in auth or SSO. Enterprise On-Prem is a separate paid product (search snippets from the [Promptfoo enterprise page](https://www.promptfoo.dev/docs/enterprise/)). Stars: 27.4k.
- **Lunary:** Licence conflicts. One index lists Apache-2.0 (last synced April 2025). A comparison page from 2026-10-18 says "not stated" ([ecosyste.ms index and comparison, search snippets](https://www.developersdigest.tech/llm-observability/lunary)). Lunary's own docs say the Docker Compose setup is "available only with Lunary Enterprise Edition" and needs `LICENSE_KEY` ([Lunary Docker Compose](https://docs.lunary.ai/more/self-hosting/docker-compose), fetched). Stars: about 1.8k (search snippet, not fetched).
- **Helicone:** Apache-2.0 ([Helicone README](https://github.com/Helicone/helicone), fetched). The production Helm chart is for Enterprise customers only ([Helicone README](https://github.com/Helicone/helicone), fetched). Helicone is in maintenance mode: "Helicone will continue operating in maintenance mode—security updates, bug fixes, and new models will keep shipping" ([Mintlify blog](https://www.mintlify.com/blog/mintlify-acquires-helicone), fetched). Mintlify announced the acquisition on 2026-03-03 (search snippet). Stars: 6.3k.
- **OpenLLMetry (Traceloop):** Apache-2.0 SDK ([OpenLLMetry README](https://github.com/traceloop/openllmetry), fetched). Stars: 7.5k.

**Corporate and activity signals**
- **Langfuse:** ClickHouse acquired Langfuse, announced 2026-01-16. Langfuse says it will stay self-hostable with no licence change expected ([Joining ClickHouse](https://langfuse.com/blog/joining-clickhouse), search snippet; [ClickHouse announcement](https://clickhouse.com/blog/clickhouse-acquires-langfuse-open-source-llm-observability), search snippet). The GitHub page shows 11,110 commits and 843 pull requests (fetched).
- **Promptfoo:** OpenAI agreed to acquire it on 2026-03-09. The blog says "The closing of the acquisition is subject to customary closing conditions" ([Promptfoo blog](https://www.promptfoo.dev/blog/promptfoo-joining-openai), fetched). Search results disagree on whether it has closed. OpenAI says it will keep the open-source project going, per the Promptfoo blog.
- **Opik:** The README says "Last updated: 2026-07-17" (fetched). That is the most recent date found for any candidate.
- **Phoenix:** Docs reference version 8.0.0 in the Docker tags and settings "since 13.5.0" (fetched). The release train is active. Exact release dates were not captured.

**Auth and SSO in the open-source edition**
- **Langfuse:** Google, Azure AD and GitHub sign-in are in OSS. Organization-level RBAC is in OSS. Project-level RBAC is Enterprise ([Pricing](https://langfuse.com/pricing-self-host), fetched; [License key](https://langfuse.com/self-hosting/license-key), fetched).
- **Phoenix:** Local accounts, with OAuth2 and LDAP listed on the overview page. The default admin is `admin@localhost` with password `admin` until changed. A strong password policy is optional ([Phoenix self-hosting](https://arize.com/docs/phoenix/self-hosting), fetched; [Phoenix configuration](https://www.arize.com/docs/phoenix/self-hosting/configuration.md), fetched).
- **Opik:** The local deployment docs describe no login, SSO or RBAC. Enterprise deployment docs go through sales ([Local deployment](https://www.comet.com/docs/opik/self-host/local_deployment), fetched). Treat OSS auth as unverified and keep the instance off the open network.
- **Laminar:** OAuth sign-in (GitHub, Google, Azure AD, Okta, Keycloak) is in every tier. By default any user can sign in to a self-hosted instance. An `allowed-emails.json` list restricts access ([Docker Compose](https://laminar.sh/docs/self-hosting/docker-compose.md), fetched).
- **LangWatch:** Email mode by default. SSO and RBAC need the enterprise licence ([Licensing](https://langwatch.ai/docs/self-hosting/licensing), fetched).

### Inferences
- For a free and open-source requirement, exclude Lunary (Compose and Helm are Enterprise-only) and Helicone (maintenance mode).
- Phoenix's ELv2 licence matters only if we ever offer the factory as a hosted service. Internal self-hosting is not restricted by that reading. Confirm with the licence text.
- Langfuse's MIT licence and "no limits" statement fit the constraint best among the data-rich options.

### Gaps
- Release dates and last-commit dates for most repos were not captured. Activity comparison is therefore partial.
- The Langfuse pricing table conflicts with the license-key page on SSO. Verify on a running instance.
- Laminar's RBAC status in OSS was not found.
- The Lunary licence is unresolved. The repo URL returned 404 when fetched.
- Promptfoo's acquisition closing status is unresolved.

## Overall answers to the three key questions

**Which platform best covers Runs, Scorers, Benchmarks and Self-improvement data with the smallest footprint?**
Phoenix is the smallest footprint with native Runs, Scorers and Benchmarks. Langfuse is the broadest, with a native Inbox and MIT licence, but it is heavier. Laminar sits between the two, with a native labeling queue and Apache-2.0 licence. Opik has the most features on paper and the heaviest stack. Self-improvement is BUILDABLE on all of them.

**Can it receive run_id-tagged OTLP spans and link a trace to an external run?**
Yes for Langfuse, Phoenix, Opik and OpenLIT, with verified OTLP endpoints. Laminar has an ingest API. None links to GitHub issues or PRs natively. Store the platform trace URL in our run record, and carry run_id and the issue or PR URL as trace metadata or attributes.

**Can human review queues act as the Inbox?**
Yes natively for Langfuse and Laminar, per their open-source feature docs. Opik likely, but its open-source status is unconfirmed. Phoenix and MLflow need a custom Inbox on their APIs.

## Unresolved items (not covered in this research)
- Traceloop's commercial backend (not researched).
- Braintrust, Weave, Logfire, SigNoz and other tools that were not on the candidate list.
- Deeper verification of Agenta, LangWatch, Lunary and Helicone features beyond the pages read.
