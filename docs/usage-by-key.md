# Usage by API key

Use the dashboard host and an authenticated dashboard cookie jar. A local CLI token in the `x-9r-cli-token` header also works. The dashboard login setting applies to both routes. Keep the dashboard private if login is disabled.

## List configured keys

```sh
base=http://localhost:20128
curl -b cookies.txt "$base/api/usage/keys?period=7d"
```

```json
{
  "period": "7d",
  "keys": [
    {
      "keyId": "2ef7370e-a246-45db-b7a3-6eb797b23e92",
      "keyName": "Team",
      "requests": 12,
      "promptTokens": 1200,
      "completionTokens": 300,
      "cost": 0.013,
      "lastUsed": "2026-10-15T09:24:30.000Z"
    }
  ]
}
```

Each row combines all models and providers for one configured key, including disabled keys. Keys without requests in the period have zero totals and a null `lastUsed`. Cost is estimated in USD. The timestamp is the latest recorded request in the period. Reports use retained request history, so deleted keys, keyless traffic and daily aggregates without matching history are excluded.

## Inspect one key

Copy `keyId` from the summary. Never put a secret API key in the URL.

```sh
id=2ef7370e-a246-45db-b7a3-6eb797b23e92
curl -b cookies.txt "$base/api/usage/keys?period=30d&keyId=$id"
curl -b cookies.txt "$base/api/usage/stats?period=30d&keyId=$id"
```

The first call returns the same array with one row. The second returns dashboard totals and breakdowns by provider, model, account, endpoint and key. Recent requests and ten-minute buckets keep their own time windows and only include this key. Pending requests, active requests and the error indicator stay empty because those live signals are global.

Both routes accept `today`, `24h` (rolling), `7d` (default), `30d`, `60d` and `all`. Calendar days include today in the server time zone. Invalid periods and empty or repeated key IDs return HTTP 400. Unknown IDs return HTTP 404.
