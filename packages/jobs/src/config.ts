import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export type ServiceConfig = {
  /**
   * `token` is the service's private secret. It is not a login: nothing sends it. Agent
   * session tokens are derived from it, so keep it stable across restarts.
   */
  port:number; token:string; allowedOrigins:string[];
  /**
   * Host names this service answers to besides loopback, such as its `tailscale serve` name
   * (`box.tailnet.ts.net`). A request addressed to anything else is refused, which is what
   * stops a web page from reaching it through DNS rebinding.
   */
  allowedHosts?:string[];
  /**
   * Tailscale logins allowed through an allowed host. Requests through `tailscale serve`
   * carry the sender's login; without this list any login is accepted, but one must be there.
   */
  tailscaleLogins?:string[];
  /** Optional machine-local browser for posting capture; absent means URL capture stays unavailable. */
  browserExecutablePath?:string;
  /**
   * Show the browser's window instead of running it headless. Sites score a visible browser
   * with a real profile as the ordinary browser it is; headless Chrome is refused outright by
   * some (SmartRecruiters, Workday). Needs a desktop session (DISPLAY or WAYLAND_DISPLAY).
   */
  browserVisible?:boolean;
  /** Private application bearer token used to spawn agent sessions; never returned to clients. */
  spawnerToken?:string;
  /** OpenRouter key for Jev, the decision model that settles close calls on the résumé kind; never returned to clients. */
  openRouterKey?:string;
  /** Only the isolated local development fixture may enable private/loopback import targets. */
  allowPrivateImport?:boolean;
};
export function assertRuntime(platform = process.platform, version = process.versions.node): void {
  if (platform !== "linux") throw new Error("The jobs service is Linux-only; Switchboard itself remains cross-platform");
  if (!/^22\.23\./.test(version)) throw new Error("Jobs currently requires the verified Node 22.23.x SQLite runtime (baseline 22.23.2)");
}
/**
 * The data directory: `JOBS_DIR`, else `data/` at the repository root (gitignored). This file
 * sits in packages/jobs/src or packages/jobs/dist, so the root is three levels up either way.
 */
export function dataDirectory(): string {
  return path.resolve(process.env["JOBS_DIR"] ?? new URL("../../../data", import.meta.url).pathname);
}
export function loadServiceConfig(): {dir:string; config:ServiceConfig} {
  const dir = dataDirectory();
  fs.mkdirSync(dir, {recursive:true,mode:0o700});
  const file = path.join(dir, "service.json");
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({port:7780,token:randomBytes(32).toString("base64url"),allowedOrigins:[]},null,2)+"\n", {mode:0o600,flag:"wx"});
  const value = JSON.parse(fs.readFileSync(file,"utf8")) as ServiceConfig;
  if (!Number.isInteger(value.port) || value.port<1 || value.port>65535 || typeof value.token!=="string" || value.token.length<24 ||
      !Array.isArray(value.allowedOrigins) || value.allowedOrigins.some(origin=>{
        try { const url=new URL(origin); return !["http:","https:"].includes(url.protocol)||url.origin!==origin; } catch { return true; }
      })) throw new Error("Invalid service.json: expected port, private token (24+ characters), and exact HTTP(S) allowedOrigins");
  if (value.browserExecutablePath !== undefined && (typeof value.browserExecutablePath !== "string" || !value.browserExecutablePath.startsWith("/")))
    throw new Error("Invalid service.json: browserExecutablePath must be an absolute path");
  if (value.browserVisible !== undefined && typeof value.browserVisible !== "boolean")
    throw new Error("Invalid service.json: browserVisible must be a boolean");
  if (value.allowPrivateImport !== undefined && typeof value.allowPrivateImport !== "boolean")
    throw new Error("Invalid service.json: allowPrivateImport must be a boolean");
  for (const field of ["allowedHosts","tailscaleLogins"] as const) {
    const list = value[field];
    if (list !== undefined && (!Array.isArray(list) || list.some(entry => typeof entry !== "string" || !entry.trim() || entry !== entry.toLowerCase().trim())))
      throw new Error(`Invalid service.json: ${field} must be a list of lowercase names`);
  }
  if (value.allowedHosts?.some(host => host.includes(":") || host.includes("/")))
    throw new Error("Invalid service.json: allowedHosts are bare host names, without a port or scheme");
  if (value.spawnerToken !== undefined && (typeof value.spawnerToken !== "string" || value.spawnerToken.length < 8))
    throw new Error("Invalid service.json: spawnerToken must be the application token (8+ characters)");
  if (value.openRouterKey !== undefined && (typeof value.openRouterKey !== "string" || value.openRouterKey.length < 8))
    throw new Error("Invalid service.json: openRouterKey must be an OpenRouter API key");
  return {dir,config:value};
}
