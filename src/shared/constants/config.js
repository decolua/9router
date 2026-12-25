// Compatibility barrel. Application constants live in ./appConfig.js; the
// provider and model tables are re-exported for pages that still import them
// from here. Client shells import appConfig.js directly so they stay light.
export * from "./appConfig.js";

// Re-export from providers.js for backward compatibility
export {
  FREE_PROVIDERS,
  OAUTH_PROVIDERS,
  DEVICE_PROVIDERS,
  APIKEY_PROVIDERS,
  WEB_COOKIE_PROVIDERS,
  AI_PROVIDERS,
  AUTH_METHODS,
} from "./providers.js";

// Re-export from models.js for backward compatibility
export {
  PROVIDER_MODELS,
  AI_MODELS,
} from "./models.js";
