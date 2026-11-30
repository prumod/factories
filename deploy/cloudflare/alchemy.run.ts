import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { parse } from "yaml";

/**
 * The dashboard's Cloudflare edge, declared once: one Tunnel carries each public hostname to its
 * factory's dashboard port on the host (and to nothing else), a proxied CNAME points the hostname at
 * the tunnel, and Access lets only the operator's email through. The factory itself (Postgres,
 * OpenSandbox, the engine) stays on the host. It also declares each factory's GitHub routing labels: see
 * docs/running.md "Expose the dashboard" and issue #103.
 *
 * Environment (read at deploy time):
 *   CLOUDFLARE_ZONE        optional: the zone, when it is not the hostname's last two labels
 *   FACTORY_OPERATOR_EMAIL the one email Access lets in
 *   FACTORY_HOSTNAME       production dashboard hostname, for example factory.example.com
 *   FACTORY_STAGING_HOSTNAME  optional staging hostname
 *   FACTORY_DNS_HOLD       ids (Prod, Staging) whose DNS record this deploy leaves alone, only while migrating
 *                          a hostname from another tunnel; default none. Never hold a record the stack manages:
 *                          a record the stack stops declaring is deleted.
 */
/**
 * Each factory's routing labels, read from the definitions (the only place that names an organization:
 * scripts/check-core.sh). A label is a `labels` entry of an automation trigger filter, created on every
 * repo that filter lists. `FACTORY_DEFINITIONS_DIR` overrides the default `definitions/`.
 */
const routingLabels = (dir: string) => {
  const found = new Map<string, { owner: string; repository: string; name: string }>();
  for (const def of readdirSync(dir, { withFileTypes: true })) {
    const automations = join(dir, def.name, "automations");
    if (!def.isDirectory() || !existsSync(automations)) continue;
    for (const a of readdirSync(automations, { withFileTypes: true })) {
      const file = join(automations, a.name, "automation.md");
      if (!existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      const front = text.startsWith("---") ? (parse(text.split("---")[1] ?? "") ?? {}) : {};
      for (const trigger of front.triggers ?? []) {
        for (const repo of trigger.filter?.repos ?? []) {
          const [owner, repository] = String(repo).split("/");
          for (const name of trigger.filter?.labels ?? []) {
            found.set(`${repo}#${name}`, { owner, repository, name });
          }
        }
      }
    }
  }
  return [...found.values()];
};

const environments = [
  { id: "Prod", hostnameKey: "FACTORY_HOSTNAME", port: 8780 },
  { id: "Staging", hostnameKey: "FACTORY_STAGING_HOSTNAME", port: 8782 },
] as const;

/** A setting that may be absent or empty (an unset GitHub Actions variable arrives as ""). */
const optional = (key: string) =>
  Config.String(key).pipe(
    Config.option,
    Effect.map((value) => (value._tag === "Some" && value.value !== "" ? value.value : undefined)),
  );

export default Alchemy.Stack(
  "factory-cloudflare",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), GitHub.providers()),
    state: Cloudflare.state({ workerName: "factory-state" }),
  },
  Effect.gen(function* () {
    // The zone is the hostname's parent domain (factory.example.com -> example.com); CLOUDFLARE_ZONE
    // overrides it for a hostname under a multi-label suffix such as example.co.uk.
    const hostname0 = yield* Config.String("FACTORY_HOSTNAME");
    const zoneName = (yield* optional("CLOUDFLARE_ZONE")) ?? hostname0.split(".").slice(-2).join(".");
    const operator = yield* Config.String("FACTORY_OPERATOR_EMAIL");
    const zone = Cloudflare.Zone.Zone.lookup({ name: zoneName });

    // The operator policy and Access application already exist when this stack is first deployed
    // (made by hand, docs/running.md): `adopt` takes them over instead of creating duplicates.
    const policy = yield* Cloudflare.Access.Policy("FactoryOperator", {
      name: "factory operator",
      decision: "allow",
      include: [{ email: operator }],
      adopt: true,
    });

    const dashboards: { id: string; host: string; port: number }[] = [];
    for (const env of environments) {
      const host = yield* optional(env.hostnameKey);
      if (host) dashboards.push({ id: env.id, host, port: env.port });
    }

    // One Access application covers every dashboard hostname. Access comes before the tunnel and DNS,
    // so a hostname is never reachable without it. No `allowedIdps`: it keeps whatever login methods
    // the Zero Trust organization has.
    yield* Cloudflare.Access.Application("Dashboard", {
      type: "self_hosted",
      name: "factory",
      domain: dashboards[0]!.host,
      destinations: dashboards.map((d) => ({ type: "public" as const, uri: d.host })),
      sessionDuration: "24h",
      policies: [policy],
      adopt: true,
    });

    // A tunnel of its own for the factory: it never touches the shared tunnel that carries ssh, rdp
    // and other hosts. One rule per dashboard port; run its connector as a second cloudflared service.
    const tunnel = yield* Cloudflare.Tunnel.Tunnel("FactoryTunnel", {
      name: "factory-dashboard",
      configSrc: "cloudflare",
      ingress: [
        ...dashboards.map((d) => ({ hostname: d.host, service: `http://127.0.0.1:${d.port}` })),
        { service: "http_status:404" },
      ],
    });

    // DNS points a hostname at a tunnel, so it is the switch that moves traffic, and a record the stack
    // stops declaring is deleted. So every dashboard's record is always declared. To migrate a hostname
    // that already has a record on another tunnel, hold it back first with FACTORY_DNS_HOLD (for example
    // "Prod,Staging"), run the new tunnel's connector, then release one id at a time. Deploy with
    // `--adopt` to take over a record that already exists.
    const hold = ((yield* optional("FACTORY_DNS_HOLD")) ?? "").split(",");
    for (const d of dashboards.filter((d) => !hold.includes(d.id))) {
      yield* Cloudflare.DNS.Record(`${d.id}Dns`, {
        zoneId: zone.zoneId,
        name: d.host,
        type: "CNAME",
        content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
        proxied: true,
      });
    }

    // Routing labels: production's, and staging's ("<label>@staging") when staging is declared.
    const staging = dashboards.some((d) => d.id === "Staging");
    const definitions =
      process.env.FACTORY_DEFINITIONS_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../definitions");
    for (const label of routingLabels(definitions)) {
      // Retained: the next change stops declaring the labels (#261), and a label Alchemy deletes is
      // gone from every issue that carries it. `retain` keeps the label on GitHub when Alchemy forgets it.
      yield* GitHub.Label(`${label.repository}-${label.name}`, {
        ...label,
        color: "0e8a16",
        description: "Factory picks this up (managed by Alchemy)",
      }).pipe(Alchemy.RemovalPolicy.retain());
      if (staging) {
        yield* GitHub.Label(`${label.repository}-${label.name}@staging`, {
          ...label,
          name: `${label.name}@staging`,
          color: "fbca04",
          description: "Staging factory picks this up (managed by Alchemy)",
        }).pipe(Alchemy.RemovalPolicy.retain());
      }
    }

    // Run on the host: sudo cloudflared service install <token>
    return { tunnelToken: tunnel.token };
  }),
);
