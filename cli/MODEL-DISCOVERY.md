# Filtering a provider catalog

Use **Model discovery** on a live provider's dashboard, or run these commands against a running local 9Router.

```sh
9router models list --provider cline --filter free
9router models import --provider cline --filter free
9router models import --provider openrouter --include '*/foo*' --exclude '*preview*'
9router models import --provider cline --filter all
```

List previews an explicit filter or shows the saved selection. Import refreshes and replaces the shared provider policy. Use `--port` for a different loopback port. If dashboard authentication is enabled, supply the existing session cookie header through `NINEROUTER_DASHBOARD_COOKIE`. Keep it private.

Use `free`, `paid`, `:free`, `custom` or `all`. A positive input or output price means paid. Two zero prices mean free. Where those are unavailable, use an explicit provider free flag, then fall back to the literal `:free` suffix or a case-sensitive `--marker` for free discovery. Unknown prices do not count as paid. The `:free` mode only checks the suffix. Include and exclude each take one case-sensitive whole-ID pattern with * wildcards. Exclusion wins.

Clients can narrow discovery further with `GET /v1/models?filter=free`. The provider policy applies across accounts and persists across refreshes. The raw catalog remains available to routing. Filtering does not grant model access, enable disabled entries, or delete existing custom models.
