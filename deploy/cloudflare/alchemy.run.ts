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
 * OpenSandbox, the engine) stays on the host. See docs/running.md "Expose the dashboard".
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
    // GitHub: the routing labels this stack used to declare are in its state, retained (#263). The provider
    // stays until a deploy has dropped those rows; the labels themselves stay on GitHub.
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

    // Run on the host: sudo cloudflared service install <token>
    return { tunnelToken: tunnel.token };
  }),
);
