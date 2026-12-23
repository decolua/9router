# Fill in code with Codestral

Use `POST /v1/fim/completions` to complete code between a prefix and a suffix. Configure a Mistral API key in Providers and send your 9Router key to the gateway. Restricted keys need access to `mistral/codestral-latest`.

```bash
curl http://localhost:20128/v1/fim/completions \
  -H "Authorization: Bearer $NINEROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mistral/codestral-latest",
    "prompt": "def add(a, b):\n    return ",
    "suffix": "\n\nassert add(2, 3) == 5",
    "max_tokens": 16,
    "temperature": 0
  }'
```

Read the inserted text from `choices[0].message.content`. Omit `suffix` to continue a prefix. Both `codestral-latest` and the qualified ID select the same model. It is also the default when you omit `model`.

Set `stream` to `true` for the native event stream and read `choices[0].delta.content` until `[DONE]`. The gateway passes through the [Mistral FIM](https://docs.mistral.ai/api/endpoint/fim) generation options `max_tokens`, `min_tokens`, `temperature`, `top_p`, `random_seed`, `stop` and `prompt_cache_key`. It omits client metadata and records token counts when the provider supplies usage.

Both portions of the supplied code go to Mistral. Use the regular Mistral API connection for this endpoint and keep secrets out of the prompt and suffix.
