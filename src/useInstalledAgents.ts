import type { AgentSettings, InstalledAgents, Invoke } from "./model.ts";
import { useEffect, useState } from "react";
import { agentCatalog } from "../shared/agent-catalog.mts";
import { errorText } from "./ui";

export function useInstalledAgents(invoke: Invoke, settings: AgentSettings, enabled = true): InstalledAgents {
  const [installed, setInstalled] = useState<Set<string> | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setError("");
    setInstalled(null);
    invoke("detectAgents").then(rows => {
      if (active) setInstalled(new Set(rows.filter(row => row.bin).map(row => row.provider)));
    }).catch((err: unknown) => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [invoke, enabled, revision]);
  return {
    agents: agentCatalog.filter(agent => installed?.has(agent.id) && settings?.agents?.[agent.id]?.enabled !== false),
    loading: enabled && !installed && !error,
    error,
    retry: () => setRevision(value => value + 1),
  };
}
