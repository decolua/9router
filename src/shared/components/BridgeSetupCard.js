"use client";

// Setup panel for bridge providers.
// A bridge provider has no credential to paste: a companion process on this
// machine holds the session and answers on loopback. This card explains how to
// get that process running for the current install, so every user links their
// own account instead of inheriting someone else's.

import PropTypes from "prop-types";
import { Card, Badge } from "@/shared/components";

const BRIDGE_SETUP = {
  "metaai-wa": {
    process: "tools/whatsapp-meta-bridge",
    endpoint: "http://127.0.0.1:8788/v1/chat/completions",
    envVar: "META_AI_BRIDGE_URL",
    model: "metaai/meta-ai",
    build: "cd tools/whatsapp-meta-bridge && go build -o wametaai .",
    run: "WA_PHONE=<your number> ./wametaai",
    steps: [
      "Build the bridge next to this repo.",
      "Run it once with WA_PHONE set to your own number, then open WhatsApp > Linked devices > Link a device and approve the pairing code it prints.",
      "Leave it running. The session is written to wametaai.db on this machine only, so it is never shared with anyone else.",
    ],
  },
};

function CodeLine({ children }) {
  return (
    <code className="block overflow-x-auto rounded-md bg-black/30 px-3 py-2 font-mono text-xs text-text-main">
      {children}
    </code>
  );
}

CodeLine.propTypes = { children: PropTypes.node.isRequired };

export default function BridgeSetupCard({ providerId }) {
  const setup = BRIDGE_SETUP[providerId];
  if (!setup) return null;

  return (
    <Card className="xl:col-span-2">
      <div className="mb-4 flex items-center gap-3">
        <div className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
          <span className="material-symbols-outlined text-[20px]">cable</span>
        </div>
        <div className="flex-1">
          <p className="text-sm font-medium">Local bridge</p>
          <p className="text-xs text-text-muted">
            No API key. A companion process on this machine holds its own WhatsApp session and relays
            prompts to Meta AI.
          </p>
        </div>
        <Badge variant="warning" size="sm">Loopback only</Badge>
      </div>

      <div className="space-y-4">
        <div>
          <p className="mb-1 text-xs font-medium text-text-muted">Endpoint</p>
          <CodeLine>{setup.endpoint}</CodeLine>
          <p className="mt-1 text-xs text-text-muted">
            Set <span className="font-mono">{setup.envVar}</span> to point 9router at a bridge running
            on another loopback port.
          </p>
        </div>

        <div>
          <p className="mb-2 text-xs font-medium text-text-muted">Setup</p>
          <ol className="list-decimal space-y-2 pl-5 text-sm">
            {setup.steps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
          <div className="mt-3 space-y-2">
            <CodeLine>{setup.build}</CodeLine>
            <CodeLine>{setup.run}</CodeLine>
          </div>
        </div>

        <div className="rounded-md border border-white/10 px-3 py-2 text-xs text-text-muted">
          Call the model as <span className="font-mono">{setup.model}</span>. Tool calling works: the
          bridge folds your function definitions into the prompt and turns the reply back into standard{" "}
          <span className="font-mono">tool_calls</span>. Anyone who can reach the bridge can speak as
          your WhatsApp account, so keep it bound to 127.0.0.1.
        </div>
      </div>
    </Card>
  );
}

BridgeSetupCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};
