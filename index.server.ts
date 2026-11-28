import { defineRpc } from "@getpaseo/plugin";
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { handleForgeReviewDiff } from "./server/forge-review-diff.mjs";
import { handleForgeReviewList } from "./server/forge-review-list.mjs";
import { parseGitRemoteLocation } from "./server/git-remote.mjs";

const projectId = z.string().min(1).max(256);
const patch = z.object({
  path: z.string(), previousPath: z.string().optional(), status: z.string(),
  additions: z.number().int().nonnegative().nullable(), deletions: z.number().int().nonnegative().nullable(), patch: z.string().nullable(),
});
const diff = defineRpc({
  name: "review.diff", input: z.object({ projectId, url: z.string().max(1024) }),
  output: z.union([z.object({ error: z.string() }), z.object({ revision: z.string(), hasMore: z.boolean(), files: z.array(patch) })]),
});
const review = z.object({
  kind: z.literal("change_request"), forge: z.literal("gitlab"), number: z.number().int().positive(), title: z.string(), url: z.string(),
  state: z.string(), projectPath: z.string(), body: z.string().optional(), headRefName: z.string().optional(),
  baseRefName: z.string().optional(), updatedAt: z.string().optional(),
});
const list = defineRpc({
  name: "review.list", input: z.object({ projectId, page: z.number().int().min(1).max(100000).optional(), createdBefore: z.string().max(32).optional() }),
  output: z.union([z.object({ error: z.string() }), z.object({ items: z.array(review), createdBefore: z.string(), nextPage: z.number().int().positive().nullable() })]),
});
const status = defineRpc({ name: "review.status", input: z.object({}), output: z.object({ version: z.literal(1) }) });
type Context = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1];

function adapter(paseo: Context["paseo"], requestedForge: "github" | "gitlab" | null) {
  let output: Record<string, unknown> = {};
  let remote: Promise<string | null> | undefined;
  function readRemote(cwd: string) {
    return remote ??= execCommand("git", ["config", "--local", "--get", "remote.origin.url"], {
      cwd, timeout: 4500, maxBuffer: 32 * 1024, shell: false,
    }).then(({ stdout }) => stdout.trim() || null, () => null);
  }
  return {
    emit({ payload }: { payload: Record<string, unknown> }) { const { requestId: _, ...result } = payload; output = result; },
    result: () => output,
    delivery: {},
    projectRegistry: {
      async get(id: string) {
        const { projects } = await paseo.projects.list();
        const project = projects.find((item) => item.projectId === id);
        return project && { kind: project.projectKind, rootPath: project.projectRootPath };
      },
    },
    workspaceGitService: {
      resolveRepoRemoteUrl: readRemote,
      async resolveForge(cwd: string) {
        const location = parseGitRemoteLocation(await readRemote(cwd));
        if (!location) return null;
        const { host } = location;
        if (host === "github.com" || host === "ssh.github.com") return { host, forge: "github" };
        if (host === "gitlab.com" || host === "altssh.gitlab.com") return { host, forge: "gitlab" };
        // For diff the URL shape chooses the CLI; the handler still checks repo, host and canonical URL.
        if (requestedForge) return { host, forge: requestedForge };
        // For listing, defer to stock forge search unless this host is configured for glab.
        try {
          await execCommand("glab", ["auth", "status", "--hostname", host], { cwd, timeout: 5000, maxBuffer: 32 * 1024, shell: false });
          return { host, forge: "gitlab" };
        } catch { return null; }
      },
    },
  };
}

export default function contribute(server: PluginServerContext) {
  server.handle(status, async () => ({ version: 1 as const }));
  server.handle(diff, async (input, { paseo }) => {
    const session = adapter(paseo, input.url.includes("/-/merge_requests/") ? "gitlab" : "github");
    await handleForgeReviewDiff(session, { ...input, requestId: "plugin" });
    return diff.output.parse(session.result());
  });
  server.handle(list, async (input, { paseo }) => {
    const session = adapter(paseo, null);
    await handleForgeReviewList(session, { ...input, requestId: "plugin" });
    return list.output.parse(session.result());
  });
  return () => {};
}
