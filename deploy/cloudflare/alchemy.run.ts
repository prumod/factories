import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/**
 * The dashboard's Cloudflare edge, declared once: one Tunnel carries each public hostname to its
 * factory's dashboard port on the host (and to nothing else), a proxied CNAME points the hostname at
 * the tunnel, and Access lets only the operator's email through. The factory itself (Postgres,
 * OpenSandbox, the engine) stays on the host. It also declares each factory's GitHub routing labels: see docs/running.md "Expose the dashboard" and issue #103.
 *
 * Environment (read at deploy time):
 *   CLOUDFLARE_ZONE        the zone, for example example.com
 *   FACTORY_OPERATOR_EMAIL the one email Access lets in
 *   FACTORY_HOSTNAME       production dashboard hostname, for example factory.example.com
 *   FACTORY_STAGING_HOSTNAME  optional staging hostname
 */
/** Each factory's routing label on its target repo (docs/running.md; definitions/<name>/factory.yaml). */
const routingLabels = [
  { owner: "prumod", repository: "factory-test", name: "factory:Prumod" },
  { owner: "prumod", repository: "cairn", name: "factory:Cairn" },
] as const;

const environments = [
  { id: "Prod", hostnameKey: "FACTORY_HOSTNAME", port: 8780 },
  { id: "Staging", hostnameKey: "FACTORY_STAGING_HOSTNAME", port: 8782 },
] as const;

export default Alchemy.Stack(
  "factory-cloudflare",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), GitHub.providers()),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const zoneName = yield* Config.String("CLOUDFLARE_ZONE");
    const operator = yield* Config.String("FACTORY_OPERATOR_EMAIL");
    const zone = Cloudflare.Zone.Zone.lookup({ name: zoneName });

    // One policy: Access denies everyone no Allow policy matches.
    const policy = yield* Cloudflare.Access.Policy("FactoryOperator", {
      name: "factory operator",
      decision: "allow",
      include: [{ email: operator }],
    });
    const pin = yield* Cloudflare.Access.IdentityProvider("Pin", { type: "onetimepin" });

    const dashboards: { id: string; host: string; port: number }[] = [];
    for (const env of environments) {
      const hostname = yield* Config.String(env.hostnameKey).pipe(Config.option);
      if (hostname._tag === "Some") dashboards.push({ id: env.id, host: hostname.value, port: env.port });
    }

    // Access first, so a hostname is never reachable without it.
    for (const d of dashboards) {
      yield* Cloudflare.Access.Application(`${d.id}Dashboard`, {
        type: "self_hosted",
        domain: d.host,
        sessionDuration: "24h",
        allowedIdps: [pin.identityProviderId],
        policies: [policy],
      });
    }

    // One tunnel for the host (cloudflared allows one service per host): one rule per dashboard port.
    const tunnel = yield* Cloudflare.Tunnel.Tunnel("FactoryTunnel", {
      configSrc: "cloudflare",
      ingress: [
        ...dashboards.map((d) => ({ hostname: d.host, service: `http://127.0.0.1:${d.port}` })),
        { service: "http_status:404" },
      ],
    });

    for (const d of dashboards) {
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
    for (const label of routingLabels) {
      yield* GitHub.Label(`${label.repository}-${label.name}`, {
        ...label,
        color: "0e8a16",
        description: "Factory picks this up",
      });
      if (staging) {
        yield* GitHub.Label(`${label.repository}-${label.name}@staging`, {
          ...label,
          name: `${label.name}@staging`,
          color: "fbca04",
          description: "Staging factory picks this up",
        });
      }
    }

    // Run on the host: sudo cloudflared service install <token>
    return { tunnelToken: tunnel.token };
  }),
);
