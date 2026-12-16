// Snapshot of the chat models published by CodeBuddy's product-config endpoint
// (copilot.tencent.com/v3/config, fetched 2026-12-16). The gateway's
// maxInputTokens/maxOutputTokens/supportsImages/reasoning fields are the
// source of truth for capabilities and picker levels; the live service in
// open-sse/services/codebuddyModels.js refreshes this metadata at runtime and
// this table is the offline/fallback copy.
export const CODEBUDDY_MODELS_SNAPSHOT = [
  {
    "id": "hy4std",
    "name": "Hy4",
    "aliases": [
      "hy4free"
    ],
    "maxInputTokens": 960000,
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
    "id": "hy4flash-free",
    "name": "Hy4 flash",
    "aliases": [
      "hy4flash-dev"
    ],
    "maxInputTokens": 960000,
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
    "id": "hy4flash",
    "name": "Hy4 flash",
    "maxInputTokens": 960000,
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
    "id": "minimax-m4",
    "name": "MiniMax-M4",
    "aliases": [
      "minimax-m2.7",
      "minimax-m2.7-ioa"
    ],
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
        "xhigh",
        "max"
      ]
    }
  },
  {
    "id": "deepseek-v4.1-flash",
    "name": "DeepSeek-V4.1-Flash",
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
        "high",
        "max"
      ]
    }
  },
  {
    "id": "glm-5.4",
    "name": "GLM-5.4",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 32768,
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
    "id": "glm-5.3",
    "name": "GLM-5.3",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 64000,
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
        "high",
        "max"
      ]
    }
  },
  {
    "id": "glm-5.3-flash",
    "name": "GLM-5.3-Flash",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 131072,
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
    "id": "glm-5.2",
    "name": "GLM-5.2",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 64000,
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
    "id": "space-bunny",
    "name": "Space-Bunny",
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
    "aliases": [
      "kimi-k2.6",
      "kimi-k2.6-ioa"
    ],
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
    "id": "kimi-k3-1",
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
    "id": "kimi-k2.8-preview",
    "name": "Kimi-K2.8-Preview",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 64000,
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
    "id": "deepseek-v4-pro",
    "name": "DeepSeek-V4-Pro",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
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
    "id": "step-5",
    "name": "Step-5",
    "aliases": [
      "step-5-preview"
    ],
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
        "low",
        "medium",
        "high"
      ]
    }
  },
  {
    "id": "mimo-v2.6-pro",
    "name": "Xiaomi MiMo-V2.6-Pro",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 128000,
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
    "id": "deepseek-v4-flash",
    "name": "Deepseek-V4-Flash",
    "maxInputTokens": 1000000,
    "maxOutputTokens": 50000,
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
    "id": "deepseek-v3-2-volc",
    "name": "DeepSeek-V3.2",
    "maxInputTokens": 96000,
    "maxOutputTokens": 32000,
    "supportsImages": false,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "high",
      "summary": "auto"
    }
  },
  {
    "id": "minimax-m2.5",
    "name": "MiniMax-M2.5",
    "maxInputTokens": 200000,
    "maxOutputTokens": 48000,
    "supportsImages": false,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "high",
      "summary": "auto"
    }
  },
  {
    "id": "glm-5.0",
    "name": "GLM-5.0",
    "maxInputTokens": 200000,
    "maxOutputTokens": 48000,
    "supportsImages": false,
    "supportsReasoning": true,
    "supportsToolCall": true
  },
  {
    "id": "glm-5.0-turbo",
    "name": "GLM-5.0-Turbo",
    "maxInputTokens": 200000,
    "maxOutputTokens": 48000,
    "supportsImages": false,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "medium",
      "summary": "auto"
    }
  },
  {
    "id": "glm-4.7",
    "name": "GLM-4.7",
    "maxInputTokens": 200000,
    "maxOutputTokens": 48000,
    "supportsImages": false,
    "supportsReasoning": true,
    "supportsToolCall": true
  },
  {
    "id": "glm-4.6",
    "name": "GLM-4.6",
    "maxInputTokens": 168000,
    "maxOutputTokens": 32000,
    "supportsImages": false,
    "supportsReasoning": true,
    "supportsToolCall": true
  },
  {
    "id": "glm-4.6v",
    "name": "GLM-4.6V",
    "maxInputTokens": 128000,
    "maxOutputTokens": 32000,
    "supportsImages": true,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "reasoning": {
      "effort": "high",
      "summary": "auto"
    }
  },
  {
    "id": "kimi-k2.5",
    "name": "Kimi-K2.5",
    "maxInputTokens": 164000,
    "maxOutputTokens": 32000,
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
    "id": "kimi-k2-thinking",
    "name": "Kimi-K2-Thinking",
    "maxInputTokens": 164000,
    "maxOutputTokens": 32000,
    "supportsImages": false,
    "supportsReasoning": true,
    "supportsToolCall": true,
    "onlyReasoning": true,
    "reasoning": {
      "effort": "high",
      "summary": "auto"
    }
  },
  {
    "id": "hy4-preview-x",
    "name": "Hy4 preview",
    "maxInputTokens": 960000,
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
    "id": "hunyuan-chat",
    "name": "Hunyuan-Turbos",
    "maxInputTokens": 200000,
    "maxOutputTokens": 8192,
    "supportsImages": false,
    "supportsToolCall": true
  }
];
