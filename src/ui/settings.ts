/**
 * The Tripo settings view, served by ue-mcp as ui://tripo/settings.html and
 * opened from the Settings button on the plugin's row. An MCP Apps view: it
 * talks to its host only through the ext-apps App class, and calls only this
 * plugin's app-only actions (auth_status, set_key, clear_key, login_start,
 * login_poll). It never sees the API key after it is saved.
 *
 * Bundled with its dependencies into one self-contained HTML file by
 * scripts/build-ui.mjs.
 */
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const KEYS_URL = "https://developers.tripo3d.ai/en/keys";
const KEYS_URL_CN = "https://developers.tripo3d.com/zh/keys";

interface AuthStatus {
  key: { set: boolean; source: "env" | "store" | null };
  signedIn: boolean;
  account?: string;
  region?: string;
  balance?: number;
}

interface LoginStarted {
  url: string;
  code?: string;
  expiresAt?: string;
  pollAfterMs: number;
}

interface LoginPolled {
  state: "pending" | "done" | "expired" | "error";
  message?: string;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const app = new App({ name: "Tripo settings", version: "0.2.5" }, {});

/** Run one of the plugin's app-only actions and return its data, or throw its error. */
async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  // Studio routes a view call by the plugin prefix, so name it tripo_<action>.
  const result = await app.callServerTool({ name: `tripo_${name}`, arguments: args });
  const text = (result.content ?? []).find((c): c is { type: "text"; text: string } => c.type === "text")?.text ?? "";
  if (result.isError) throw new Error(text.replace(/^Error \[[A-Z_]+\]:\s*/, "") || "The call failed.");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(text || "The call returned nothing.");
  }
}

function setBusy(busy: boolean): void {
  for (const id of ["save", "clear", "signin", "region"]) ($(id) as HTMLButtonElement).disabled = busy;
  if (!busy) ($("clear") as HTMLButtonElement).disabled = !lastStatus || lastStatus.key.source !== "store";
}

function showError(message: string | null): void {
  const el = $("error");
  el.textContent = message ?? "";
  el.hidden = !message;
}

let lastStatus: AuthStatus | null = null;

function render(s: AuthStatus): void {
  lastStatus = s;
  const account = $("account");
  if (s.signedIn) {
    const parts = [s.account ?? "Signed in"];
    if (s.region) parts.push(s.region === "cn" ? "China mainland" : "International");
    if (typeof s.balance === "number") parts.push(`${s.balance.toLocaleString()} credits`);
    account.textContent = parts.join(" · ");
    account.dataset.state = "ok";
  } else {
    account.textContent = "Not signed in. Save an API key or sign in with Tripo.";
    account.dataset.state = "off";
  }
  $("keystate").textContent =
    s.key.source === "env" ? "Set by the TRIPO_API_KEY environment variable, which takes precedence over a saved key."
    : s.key.source === "store" ? "A key is saved."
    : "No key is saved.";
  ($("clear") as HTMLButtonElement).disabled = s.key.source !== "store";
}

async function refresh(): Promise<void> {
  showError(null);
  try {
    render(await call<AuthStatus>("auth_status"));
  } catch (e) {
    showError((e as Error).message);
  }
}

async function saveKey(event: Event): Promise<void> {
  event.preventDefault();
  const input = $("apikey") as HTMLInputElement;
  const value = input.value.trim();
  if (!value) {
    showError("Enter an API key first.");
    return;
  }
  setBusy(true);
  showError(null);
  try {
    render(await call<AuthStatus>("set_key", { apiKey: value }));
    input.value = "";
  } catch (e) {
    showError((e as Error).message);
  } finally {
    setBusy(false);
  }
}

async function clearKey(): Promise<void> {
  setBusy(true);
  showError(null);
  try {
    render(await call<AuthStatus>("clear_key"));
  } catch (e) {
    showError((e as Error).message);
  } finally {
    setBusy(false);
  }
}

let polling: ReturnType<typeof setTimeout> | null = null;

function stopPolling(): void {
  if (polling) clearTimeout(polling);
  polling = null;
}

async function signIn(): Promise<void> {
  stopPolling();
  setBusy(true);
  showError(null);
  const region = ($("region") as HTMLSelectElement).value;
  try {
    const started = await call<LoginStarted>("login_start", { region });
    if (!started.url) {
      // A sign-in begun earlier was approved in the meantime.
      $("device").hidden = true;
      await refresh();
      setBusy(false);
      return;
    }
    $("code").textContent = started.code ?? "";
    ($("open") as HTMLButtonElement).onclick = () => void app.openLink({ url: started.url });
    $("device").hidden = false;
    $("pollstate").textContent = "Waiting for you to approve the code in your browser.";
    void app.openLink({ url: started.url });
    const poll = async (): Promise<void> => {
      let r: LoginPolled;
      try {
        r = await call<LoginPolled>("login_poll");
      } catch (e) {
        r = { state: "error", message: (e as Error).message };
      }
      if (r.state === "pending") {
        polling = setTimeout(() => void poll(), started.pollAfterMs || 5000);
        return;
      }
      polling = null;
      setBusy(false);
      if (r.state === "done") {
        $("device").hidden = true;
        await refresh();
      } else {
        $("pollstate").textContent = r.state === "expired" ? "The code expired. Sign in again for a new one." : "";
        if (r.state === "error") showError(r.message ?? "Sign-in failed.");
      }
    };
    polling = setTimeout(() => void poll(), started.pollAfterMs || 5000);
  } catch (e) {
    showError((e as Error).message);
    setBusy(false);
  }
}

function applyHostContext(ctx: ReturnType<App["getHostContext"]>): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

app.onhostcontextchanged = (ctx) => applyHostContext({ ...app.getHostContext(), ...ctx });
app.onteardown = async () => {
  stopPolling();
  return {};
};

($("keyform") as HTMLFormElement).addEventListener("submit", (e) => void saveKey(e));
($("clear") as HTMLButtonElement).addEventListener("click", () => void clearKey());
($("signin") as HTMLButtonElement).addEventListener("click", () => void signIn());
($("getkey") as HTMLAnchorElement).addEventListener("click", (e) => {
  e.preventDefault();
  void app.openLink({ url: ($("region") as HTMLSelectElement).value === "cn" ? KEYS_URL_CN : KEYS_URL });
});

void app.connect().then(() => {
  applyHostContext(app.getHostContext());
  void refresh();
}).catch((e: unknown) => showError(`Could not reach the host: ${(e as Error).message}`));
