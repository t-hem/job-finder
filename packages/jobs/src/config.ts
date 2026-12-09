import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export type ServiceConfig = {
  port:number; token:string; allowedOrigins:string[];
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
  if (value.spawnerToken !== undefined && (typeof value.spawnerToken !== "string" || value.spawnerToken.length < 8))
    throw new Error("Invalid service.json: spawnerToken must be the application token (8+ characters)");
  return {dir,config:value};
}
