# Webhooks (`webhooks/<name>.yaml`)

**Webhooks** register custom third-party event sources (such as Sentry, PagerDuty, Vercel, or internal CI) so [`automations`](./automations.md) can act on authenticated inbound deliveries.

- **Path:** `webhooks/<name>.yaml`
- **Schema:** [`schemas/webhook.schema.json`](../schemas/webhook.schema.json)
- **Specification:** [`SPEC.md` §5.6](../SPEC.md#56-webhooks-webhooksnameyaml)

---

## Example

```yaml
authMode: signature
signatureScheme: sentry
secretName: SENTRY_WEBHOOK_SECRET
deliveryIdHeader: Sentry-Hook-Resource
enabled: true
```

---

## Overview

- **Authenticated ingress:** Supports bearer token headers, URL tokens, and cryptographic request signatures so untrusted traffic is rejected before reaching any worker.
- **No embedded secrets:** Webhook files reference a managed secret by name rather than storing tokens or signing keys in the repository.

## Further reading

For supported signature schemes and end-to-end setup guides as implemented within Warp Factories, see [Triggering automations with custom webhooks](https://docs.warp.dev/factories/webhooks/) in the Warp documentation.
