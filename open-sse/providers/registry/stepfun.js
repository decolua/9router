export default {
  id: "stepfun",
  alias: "stepfun",
  category: "apikey",
  display: {
    name: "StepFun",
    icon: "stairs",
    color: "#0053FF",
    textIcon: "SF",
    website: "https://platform.stepfun.ai",
    notice: { apiKeyUrl: "https://platform.stepfun.ai/interface-key" },
  },
  transport: {
    baseUrl: "https://api.stepfun.ai/v1/chat/completions",
    validateUrl: "https://api.stepfun.ai/v1/models",
  },
  models: [
    { id: "step-5", name: "Step 5" },
    { id: "step-5-preview", name: "Step 5 Preview" },
    { id: "step-3.7-flash", name: "Step 3.7 Flash" },
    { id: "step-3.5-flash", name: "Step 3.5 Flash" },
    { id: "step-3.5-flash-2603", name: "Step 3.5 Flash 2603" },
  ],
};
