"use client";
import { useState } from "react";

const SNIPPETS = {
  curl: `curl https://your-host/v1/chat/completions \\
  -H "Authorization: Bearer $NINEROUTER_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "auto",
    "messages": [{ "role": "user", "content": "hi" }]
  }'`,
  python: `from openai import OpenAI

client = OpenAI(
    base_url="https://your-host/v1",
    api_key=os.environ["NINEROUTER_KEY"],
)

client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "hi"}],
)`,
  node: `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://your-host/v1",
  apiKey: process.env.NINEROUTER_KEY,
});

await client.chat.completions.create({
  model: "auto",
  messages: [{ role: "user", content: "hi" }],
});`,
};

const TABS = Object.keys(SNIPPETS);

export default function Endpoint() {
  const [tab, setTab] = useState("curl");

  return (
    <section id="endpoint" className="mt-10 sm:mt-14">
      <div className="grid min-w-0 gap-3 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <div className="flex min-w-0 flex-col justify-center rounded-[28px] bg-[var(--md-secondary-container)] p-6 sm:p-8">
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--md-on-secondary-container)]/70">Endpoint</span>
          <h2 className="mt-1.5 text-[26px] font-semibold leading-tight tracking-[-0.03em] text-[var(--md-on-secondary-container)] sm:text-[32px]">
            Same SDK.
            <br />
            Different address.
          </h2>
          <p className="mt-3 text-[13px] leading-relaxed text-[var(--md-on-secondary-container)]/85">
            Every route speaks the OpenAI chat-completions schema, so switching is a
            one-line change and a model alias of <code className="rounded-md bg-[var(--md-surface-container-lowest)] px-1.5 py-0.5 font-mono text-[11.5px] text-[var(--md-on-secondary-container)]">auto</code>.
          </p>

          <div className="mt-5 space-y-2">
            {[
              ["Base URL", "/v1"],
              ["Auth", "Bearer <router-key>"],
              ["Streaming", "SSE passthrough"],
            ].map(([k, v]) => (
              <div key={k} className="flex items-center justify-between rounded-2xl bg-[var(--md-surface-container-lowest)]/90 px-3.5 py-2.5">
                <span className="text-[12px] font-medium text-[var(--md-on-secondary-container)]/75">{k}</span>
                <span className="min-w-0 break-all text-right font-mono text-[12px] font-semibold text-[var(--md-on-secondary-container)]">{v}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="min-w-0 rounded-[28px] bg-[var(--md-surface-container-high)] p-4 sm:p-5">
          <div className="flex items-center gap-1 rounded-full bg-[var(--md-surface-container-lowest)] p-1">
            {TABS.map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`flex-1 rounded-full px-3 py-2 text-[12px] font-semibold capitalize transition-colors ${
                  tab === t
                    ? "bg-[var(--md-primary)] text-[var(--md-on-primary)]"
                    : "text-[var(--md-on-surface-variant)] hover:bg-[var(--md-secondary-container)] hover:text-[var(--md-on-secondary-container)]"
                }`}
              >
                {t}
              </button>
            ))}
          </div>
          <pre className="mt-3 min-h-[236px] overflow-x-auto rounded-2xl bg-[var(--md-surface-container-lowest)] p-4 font-mono text-[11.5px] leading-[1.8] text-[var(--md-on-surface)]">
            {SNIPPETS[tab]}
          </pre>
        </div>
      </div>
    </section>
  );
}
