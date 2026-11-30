/**
 * The Tripo API key as ue-mcp's plugin secret store holds it.
 *
 * The manifest declares TRIPO_API_KEY under `secrets:`, so ue-mcp keeps the
 * value per user and puts it in the server's environment, where the pinned
 * tripo-cli reads it. Task code reaches the store through `this.secrets`,
 * which ue-mcp sets on the plugin's task classes. A value never leaves this
 * module: callers see only whether a key is set and where it comes from.
 */

export const KEY_NAME = "TRIPO_API_KEY";

export interface SecretStatus {
  name: string;
  set: boolean;
  /** `env` when the user's own environment variable holds it, `store` when ue-mcp does. */
  source: "env" | "store" | null;
}

/** The part of ue-mcp's `this.secrets` the plugin uses. */
export interface SecretStore {
  set(name: string, value: string): Promise<void>;
  clear(name: string): Promise<void>;
  status(name: string): SecretStatus;
}

/** The task's secret store, or a clear error on a ue-mcp too old to have one. */
export function secretsOf(task: object): SecretStore {
  const store = (task as { secrets?: SecretStore }).secrets;
  if (!store) {
    throw new Error("This ue-mcp has no plugin secret store. Update ue-mcp with `npx ue-mcp update`, or set TRIPO_API_KEY in the server environment.");
  }
  return store;
}

/** The key's status: whether it is set and from where, never the value. */
export function keyStatus(task: object): { set: boolean; source: "env" | "store" | null } {
  const s = secretsOf(task).status(KEY_NAME);
  return { set: s.set, source: s.source };
}
