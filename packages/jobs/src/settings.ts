
export type ReviewPolicy = "required" | "auto";
export type Settings = {
  schemaVersion: 1;
  enabled: boolean;
  paused: boolean;
  /** `draft` never sends; `review` and `automatic` may, subject to `reviews.application`. */
  mode: "draft" | "review" | "automatic";
  /**
   * Which results wait for you. `auto` approves immediately and records it as automatic in
   * the history; `required` opens a review that blocks the next step until decided.
   */
  reviews: { resume: ReviewPolicy; application: ReviewPolicy };
  /** `provider` names a registered implementation; swap without code changes. */
  spawner: { provider: string; baseUrl: string;
    /** MCP address agents use to reach the run bridge; default is this service on loopback. */
    bridgeUrl?: string;
    /** At most this many agent sessions working at once; idle ones do not count. */
    maxConcurrent: number;
    /** A session with no tool call for this long counts as idle: shown, resumable, not counted. */
    idleMinutes: number;
    /** Start a new session for idle stage runs automatically (at most 3 times per run). */
    autoResume: boolean };
  /** At most this many applications per company in the queue or under way; the rest are held. Default 3. */
  perCompany?: number;
  /** The same limit for a staffing firm (TEKsystems, Apex), which posts for many clients. Default 25. */
  perStaffingFirm?: number;
  /** Start the next `perRun` jobs at the top of the queue every `everyMinutes` (capture, then tailor). Off when absent or 0. */
  autoStart?: { perRun: number; everyMinutes: number };
  /** Jev's answer on a close call is taken when its probability is at least this (percent). Default 80. */
  jevThresholdPercent?: number;
  /** Things you paste into forms often (profile links), shown on the Answers page with a copy button. */
  quickCopy?: { label: string; value: string }[];
};
export const defaultSettings = (): Settings => ({
  schemaVersion: 1, enabled: false, paused: true, mode: "draft",
  reviews: { resume: "auto", application: "required" },
  spawner: { provider: "switchboard", baseUrl: "http://127.0.0.1:7777", maxConcurrent: 4, idleMinutes: 30, autoResume: false },
});
const object = (properties: Record<string, unknown>, optional: string[] = []) => ({
  type:"object", additionalProperties:false, required:Object.keys(properties).filter(key => !optional.includes(key)), properties,
});
const policy = { enum: ["required", "auto"] };
export const settingsSchema = object({
  schemaVersion: {const:1}, enabled:{type:"boolean"}, paused:{type:"boolean"},
  mode:{enum:["draft","review","automatic"]},
  reviews: object({ resume: policy, application: policy }),
  // Provider ids are validated against the registered adapters at save time in server.ts.
  spawner: object({
    provider:{type:"string",pattern:"^[a-z0-9][a-z0-9-]{0,31}$"},
    baseUrl:{type:"string",format:"uri",pattern:"^https?://",maxLength:2048},
    bridgeUrl:{type:"string",format:"uri",pattern:"^https?://",maxLength:2048},
    maxConcurrent:{type:"integer",minimum:1,maximum:100},
    idleMinutes:{type:"integer",minimum:1,maximum:10080},
    autoResume:{type:"boolean"},
  }, ["bridgeUrl"]),
  perCompany:{type:"integer",minimum:1,maximum:100},
  perStaffingFirm:{type:"integer",minimum:1,maximum:500},
  autoStart: object({ perRun:{type:"integer",minimum:0,maximum:100}, everyMinutes:{type:"integer",minimum:5,maximum:1440} }),
  jevThresholdPercent: {type:"integer",minimum:50,maximum:100},
  quickCopy: {type:"array",maxItems:20,items:object({ label:{type:"string",minLength:1,maxLength:40}, value:{type:"string",minLength:1,maxLength:2000} })},
}, ["perCompany", "perStaffingFirm", "autoStart", "jevThresholdPercent", "quickCopy"]);
export const settingsUpdateSchema = object({
  expectedRevision:{type:"integer",minimum:1}, value:settingsSchema,
});
