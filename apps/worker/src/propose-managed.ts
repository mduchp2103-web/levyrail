// LEV-005 (docs/lev-005/spec-managed-propose-script.md): a managed `cms.publish_post` proposal made
// by an operator from the worker group, where the site's CMS credential lives. Run in the shell of
// the worker service:
//
//   tsx apps/worker/src/propose-managed.ts --org <uuid> --agent <uuid> --site <uuid> --key <text>
//     --title <text> --content-file <path> [--expires-in-hours <1..168>]
//
// It makes the proposal with the API route's own three steps (prepare, read the draft with no
// transaction open, commit), then prints one JSON line. Everything after it (policy, approval,
// dispatch, verification, cost, receipt) runs on the real path. It prints neither the title, the
// content, a URL nor a credential, and retries nothing.
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  type CmsPost,
  type CmsReader,
  type CmsSiteRef,
  ProposeActionRequest,
  RuntimeEnvError,
  checkRuntimeEnv,
} from "@levyrail/contracts";
import * as schema from "@levyrail/db";
import {
  ActionError,
  ConnectorKeyError,
  type Db,
  KillSwitchActive,
  RoleGuardError,
  actionAgents,
  commitProposal,
  connectorKeyFromEnv,
  openWorkflow,
  prepareProposal,
  readProposalDraft,
  withOrg,
} from "@levyrail/db";
import { ConfigError } from "./config.js";
import {
  CredentialError,
  cmsForJob,
  envCredentialResolver,
  sealedFirstSource,
} from "./credentials.js";
import { createWorkerPool } from "./main.js";
import { awaitRuntimeLogin, oneShot } from "./role-guard.js";
import { wordPressFactory } from "./wordpress.js";

/** The API route's bounds (apps/api/src/routes/actions.ts): an offer of at most 7 days, 100 a day. */
const MAX_OFFER_MS = 7 * 24 * 3_600_000;
const DAILY_ACTIONS = 100;

export interface ManagedArgs {
  readonly org: string;
  readonly agent: string;
  readonly site: string;
  readonly key: string;
  readonly title: string;
  readonly content: string;
  readonly expiresInHours: number;
}

export interface ManagedResult {
  readonly action_id: string;
  readonly workflow_id: string;
  readonly post_id: string;
  readonly decision: string;
  readonly created: boolean;
}

/** A refusal whose code is printed as is. The code is fixed text, never an input. */
export class ManagedProposeError extends Error {
  override readonly name = "ManagedProposeError";
  constructor(readonly code: string) {
    super(code);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^[\x20-\x7e]{1,200}$/;
const FLAGS = ["org", "agent", "site", "key", "title", "content-file", "expires-in-hours"] as const;

/**
 * The arguments, checked before any connection (spec §2 step 2). `readFile` reads the content
 * file; a bad argument is `invalid_arguments`, a file that cannot be read `content_file_unreadable`.
 */
export function parseManagedArgs(
  argv: readonly string[],
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): ManagedArgs {
  const bad = () => new ManagedProposeError("invalid_arguments");
  const v = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    const name = flag.startsWith("--") ? flag.slice(2) : "";
    if (!(FLAGS as readonly string[]).includes(name) || value === undefined || v.has(name))
      throw bad();
    v.set(name, value);
  }
  const org = v.get("org") ?? "";
  const agent = v.get("agent") ?? "";
  const site = v.get("site") ?? "";
  const key = v.get("key") ?? "";
  const title = v.get("title") ?? "";
  const file = v.get("content-file") ?? "";
  const hoursText = v.get("expires-in-hours") ?? "24";
  if (![org, agent, site].every((id) => UUID.test(id)) || !KEY.test(key) || file === "")
    throw bad();
  if (!/^[0-9]{1,3}$/.test(hoursText)) throw bad();
  const expiresInHours = Number(hoursText);
  if (expiresInHours < 1 || expiresInHours > 168) throw bad();
  let content: string;
  try {
    content = readFile(file);
  } catch {
    throw new ManagedProposeError("content_file_unreadable");
  }
  const shape = ProposeActionRequest.shape;
  if (!shape.title.safeParse(title).success || !shape.content.safeParse(content).success)
    throw bad();
  return { org, agent, site, key, title, content, expiresInHours };
}

/** A CMS failure, told apart from a database error. */
class CmsUnavailable extends Error {}

/**
 * The proposal (spec §2 steps 3 and 4): the workflow, then the API route's three steps, the CMS
 * read between two transactions and never inside one. `reader` reads one org's site.
 */
export async function proposeManaged(
  deps: {
    readonly db: Db;
    readonly reader: (orgId: string) => CmsReader;
    readonly now?: () => Date;
  },
  args: ManagedArgs,
): Promise<ManagedResult> {
  const t = (deps.now ?? (() => new Date()))();
  const principal = { orgId: args.org, agentId: args.agent };
  const w = await withOrg(deps.db, args.org, async (tx) => {
    // The API takes the agent from its key; here it is typed, so it is looked up in the org first
    // (row-level security shows the org's agents only): another org's agent is not_found.
    const agent = await tx
      .select({ id: actionAgents.id })
      .from(actionAgents)
      .where(eq(actionAgents.id, args.agent));
    if (agent.length === 0) throw new ManagedProposeError("not_found");
    return openWorkflow(
      tx,
      principal,
      { idempotencyKey: `${args.key}:workflow`, siteId: args.site },
      t,
    );
  });
  const input = {
    idempotencyKey: args.key,
    workflowId: w.workflowId,
    title: args.title,
    content: args.content,
    expiresAt: new Date(t.getTime() + args.expiresInHours * 3_600_000),
    maxExpiresAt: new Date(t.getTime() + MAX_OFFER_MS),
    dailyActionLimit: DAILY_ACTIONS,
    // No key made this proposal (#453): an operator did, from the worker group.
    apiKeyId: null,
    refuseUnderKillSwitch: true,
  };
  const prepared = await withOrg(deps.db, args.org, (tx) =>
    prepareProposal(tx, principal, input, t),
  );
  const proposed =
    prepared.kind === "replay"
      ? prepared.proposed
      : await (async () => {
          const org = deps.reader(args.org);
          const guarded: CmsReader = {
            async readPost(site: CmsSiteRef, postId: string): Promise<CmsPost> {
              try {
                return await org.readPost(site, postId);
              } catch (e) {
                // A credential that cannot be had is said as such (its code names no secret).
                if (e instanceof CredentialError) throw e;
                throw new CmsUnavailable("the CMS read failed");
              }
            },
          };
          const draft = await readProposalDraft(guarded, prepared);
          return withOrg(deps.db, args.org, (tx) =>
            commitProposal(tx, principal, input, t, prepared, draft),
          );
        })();
  return {
    action_id: proposed.actionId,
    workflow_id: w.workflowId,
    post_id: w.postId,
    decision: proposed.decision,
    created: proposed.created,
  };
}

/** The one code printed for a failure: fixed text, never a message (spec §2). */
export function failureCode(e: unknown): string {
  if (e instanceof ManagedProposeError) return e.code;
  if (e instanceof KillSwitchActive) return "kill_switch_active";
  if (e instanceof CmsUnavailable) return "cms_unavailable";
  if (e instanceof CredentialError) return `${e.name}:${e.code}`;
  if (
    e instanceof ConfigError ||
    e instanceof RuntimeEnvError ||
    e instanceof RoleGuardError ||
    e instanceof ConnectorKeyError
  )
    return e.name;
  if (e instanceof ActionError) return e.code;
  for (let c: unknown = e; c instanceof Error; c = c.cause)
    if ((c as { constraint?: unknown }).constraint === "actions_one_open_per_post")
      return "action_already_open";
  return "error";
}

/**
 * The command (spec §2): the environment check, the arguments, the worker's login guard, then the
 * proposal with the worker's own CMS reader (the site's sealed credential first, the environment
 * only without a row, as dispatch reads it). Returns the exit code.
 */
export async function runManagedPropose(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  out: { stdout(line: string): void; stderr(line: string): void },
): Promise<number> {
  try {
    const { env: mode } = checkRuntimeEnv(env);
    const args = parseManagedArgs(argv);
    const url = env.DATABASE_URL;
    if (url === undefined || url === "") throw new ConfigError("DATABASE_URL is required");
    if (!(await awaitRuntimeLogin(oneShot(url), mode, AbortSignal.timeout(30_000))))
      throw new ManagedProposeError("database_unavailable");
    const pool = createWorkerPool(url, undefined, 2, mode);
    try {
      const db = drizzle(pool, { schema }) as unknown as Db;
      const cmsFor = cmsForJob(
        sealedFirstSource(db, connectorKeyFromEnv(env), envCredentialResolver(env)),
        wordPressFactory(undefined, env),
      );
      const reader = (orgId: string): CmsReader => ({
        readPost: async (site, postId) => (await cmsFor(orgId, site)).readPost(site, postId),
      });
      out.stdout(JSON.stringify(await proposeManaged({ db, reader }, args)));
      return 0;
    } finally {
      await pool.end();
    }
  } catch (e) {
    out.stderr(`propose-managed failed: ${failureCode(e)}`);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  void runManagedPropose(process.argv.slice(2), process.env, {
    stdout: (l) => {
      console.log(l);
    },
    stderr: (l) => {
      console.error(l);
    },
  }).then((code) => {
    process.exitCode = code;
  });
}
