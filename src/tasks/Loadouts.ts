/**
 * tripo.loadouts - the built-in and project loadouts with their resolved settings. Free.
 */
import { UeMcpTask, type TaskResult } from "ue-mcp/task";
import { configOf, describeLoadout, loadoutsFrom } from "../shared/loadouts.js";

interface Options {
  name?: string;
}

export default class Loadouts extends UeMcpTask<Options> {
  get taskName(): string { return "tripo.loadouts"; }

  async execute(): Promise<TaskResult> {
    const all = loadoutsFrom(configOf(this));
    const wanted = this.options.name;
    if (wanted && !all[wanted]) {
      throw new Error(`No loadout named "${wanted}". Available: ${Object.keys(all).join(", ") || "none"}.`);
    }
    const names = wanted ? [wanted] : Object.keys(all);
    return {
      success: true,
      data: {
        loadouts: names.map((n) => describeLoadout(n, all)),
        message: names.length
          ? 'Pass one as tripo(action="generate", loadout="<name>", ...). Options in the call override the loadout field by field.'
          : "No loadouts are configured. They need ue-mcp 1.4.16-beta.12 or later, which passes the plugin its config.",
      },
    };
  }
}
