// Snapshot of the chat models published by CodeBuddy International's
// product-config endpoint (https://www.codebuddy.ai/v3/config, fetched 2026-12-31
// with a CLI client identity; IDE/... User-Agent omits data.models on intl).
// Kept separate from codebuddyModelData.js (CN): the international lineup and
// per-model limits/efforts differ from CN. Refreshed at runtime by
// open-sse/services/codebuddyModels.js; this is the offline/static fallback copy.
export const CODEBUDDY_INTL_MODELS_SNAPSHOT = [
  {
    "id": "default-model",
    "name": "Auto",
    "maxInputTokens": 176000,
    "maxOutputTokens": 24000,
    "supportsImages": true,
    "supportsToolCall": true
  },
  {
    "id": "fast-model",
    "name": "Fast",
    "maxInputTokens": 200000,
    "maxOutputTokens": 32000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "medium",
      "summary": "auto"
    }
  },
  {
    "id": "balanced-model",
    "name": "Balanced",
    "maxInputTokens": 256000,
    "maxOutputTokens": 32000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "medium",
      "summary": "auto"
    }
  },
  {
    "id": "primary-model",
    "name": "Primary",
    "maxInputTokens": 272000,
    "maxOutputTokens": 72000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "high",
      "summary": "auto"
    }
  },
  {
    "id": "deepseek-v4.1-flash",
    "name": "Deepseek-V4.1-Flash",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "high",
        "max"
      ]
    }
  },
  {
    "id": "deepseek-v4.1-flash-sg",
    "name": "Deepseek-V4.1-Flash",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "high",
        "max"
      ]
    }
  },
  {
    "id": "glm-5.3-flash",
    "name": "GLM-5.3-Flash",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 32000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": true,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "high",
        "max"
      ]
    }
  },
  {
    "id": "gpt-6-astra",
    "name": "GPT-6-Astra",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": true,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ]
    }
  },
  {
    "id": "hy4-preview",
    "name": "Hy4 Preview",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 64000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": false,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "high"
      ]
    }
  },
  {
    "id": "hy3",
    "name": "Hy3",
    "maxInputTokens": 192000,
    "maxOutputTokens": 64000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": false,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "high"
      ]
    }
  },
  {
    "id": "gpt-5.6-sol",
    "name": "GPT-5.6-Sol",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": false,
    "reasoning": {
      "canDisableThinking": true,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ]
    }
  },
  {
    "id": "gpt-5.6-terra",
    "name": "GPT-5.6-Terra",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": false,
    "reasoning": {
      "canDisableThinking": true,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ]
    }
  },
  {
    "id": "gpt-5.6-luna",
    "name": "GPT-5.6-Luna",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": false,
    "reasoning": {
      "canDisableThinking": true,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ]
    }
  },
  {
    "id": "gpt-5.5",
    "name": "GPT-5.5",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": false,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ]
    }
  },
  {
    "id": "gpt-5.4",
    "name": "GPT-5.4",
    "maxInputTokens": 272000,
    "maxOutputTokens": 72000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": false,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ]
    }
  },
  {
    "id": "glm-5.3",
    "name": "GLM-5.3",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 48000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": true,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "high",
        "max"
      ]
    }
  },
  {
    "id": "glm-5.2",
    "name": "GLM-5.2",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 48000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": false,
    "reasoning": {
      "canDisableThinking": true,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "high",
        "xhigh"
      ]
    }
  },
  {
    "id": "minimax-m3.1-flash",
    "name": "MiniMax-M3.1-Flash",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": false,
      "defaultEffort": "max",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh",
        "max"
      ]
    }
  },
  {
    "id": "kimi-k3.1-pro",
    "name": "Kimi-K3.1-Pro",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 32000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": false,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "high",
        "max"
      ]
    }
  },
  {
    "id": "kimi-k3.1-pro-highspeed",
    "name": "Kimi-K3.1-Pro-Highspeed",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 32000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "canDisableThinking": false,
      "defaultEffort": "high",
      "summary": "auto",
      "supportedEfforts": [
        "low",
        "high",
        "max"
      ]
    }
  },
  {
    "id": "kimi-k3",
    "name": "Kimi-K3",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 32000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "medium",
      "summary": "auto"
    }
  },
  {
    "id": "grok-4.7",
    "name": "Grok-4.7",
    "maxInputTokens": 500000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "defaultEffort": "high",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ]
    }
  },
  {
    "id": "gemini-3.8-flash",
    "name": "Gemini-3.8-Flash",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 65536,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "defaultEffort": "medium",
      "supportedEfforts": [
        "low",
        "medium",
        "high"
      ]
    }
  },
  {
    "id": "gpt-6-sol",
    "name": "GPT-6-Sol",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "defaultEffort": "high",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ]
    }
  },
  {
    "id": "gpt-6-luna",
    "name": "GPT-6-Luna",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "defaultEffort": "high",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ]
    }
  },
  {
    "id": "gpt-6.1-sol",
    "name": "GPT-6.1-Sol",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "defaultEffort": "high",
      "supportedEfforts": [
        "low",
        "medium",
        "high",
        "xhigh"
      ]
    }
  }
];
