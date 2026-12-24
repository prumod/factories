import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Config } from "effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const environments = [
  { id: "Prod", hostnameKey: "FACTORY_HOSTNAME", port: 8780 },
  { id: "Staging", hostnameKey: "FACTORY_STAGING_HOSTNAME", port: 8782 },
] as const;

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
    const hostname0 = yield* Config.String("FACTORY_HOSTNAME");
    const zoneName = (yield* optional("CLOUDFLARE_ZONE")) ?? hostname0.split(".").slice(-2).join(".");
    const operator = yield* Config.String("FACTORY_OPERATOR_EMAIL");
    const zone = Cloudflare.Zone.Zone.lookup({ name: zoneName });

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

    yield* Cloudflare.Access.Application("Dashboard", {
      type: "self_hosted",
      name: "factory",
      domain: dashboards[0]!.host,
      destinations: dashboards.map((d) => ({ type: "public" as const, uri: d.host })),
      sessionDuration: "24h",
      policies: [policy],
      adopt: true,
    });

    const tunnel = yield* Cloudflare.Tunnel.Tunnel("FactoryTunnel", {
      name: "factory-dashboard",
      configSrc: "cloudflare",
      ingress: [
        ...dashboards.map((d) => ({ hostname: d.host, service: `http://127.0.0.1:${d.port}` })),
        { service: "http_status:404" },
      ],
    });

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

    return { tunnelToken: tunnel.token };
  }),
);
