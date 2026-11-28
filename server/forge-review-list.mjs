import { forgeWebHost, parseGitRemoteLocation } from "./git-remote.mjs";
import { readGitLab, ReviewDiffError } from "./forge-review-diff.mjs";

const PAGE_SIZE = 50;
const segment = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/u;
let active = 0;

function mapMR(mr, project, host) {
    if (!Number.isSafeInteger(mr?.iid) || mr.iid < 1 || typeof mr.title !== "string" ||
        !["opened", "closed", "merged", "locked"].includes(mr.state)) throw new ReviewDiffError("invalid_review_entry");
    const canonical = `https://${host}/${project}/-/merge_requests/${mr.iid}`;
    if (mr.web_url !== canonical) throw new ReviewDiffError("review_identity_mismatch");
    return {
        kind: "change_request", forge: "gitlab", number: mr.iid, title: mr.title, url: canonical,
        state: mr.state === "opened" ? "open" : mr.state, projectPath: project,
        body: typeof mr.description === "string" ? mr.description.slice(0, 20_000) : undefined,
        headRefName: typeof mr.source_branch === "string" ? mr.source_branch : undefined,
        baseRefName: typeof mr.target_branch === "string" ? mr.target_branch : undefined,
        updatedAt: typeof mr.updated_at === "string" ? mr.updated_at : undefined,
    };
}

export async function handleForgeReviewList(session, msg) {
    const respond = (result) => session.emit({ type: "forge.review_list.response", payload: { requestId: msg.requestId, ...result } });
    if (active >= 8) return respond({ error: "busy" });
    active++;
    try {
        const project = await session.projectRegistry.get(msg.projectId);
        if (project?.kind !== "git") return respond({ error: "unknown_project" });
        const cwd = project.rootPath;
        const resolution = await session.workspaceGitService.resolveForge(cwd);
        if (resolution?.forge !== "gitlab") return respond({ error: "unsupported_forge" });
        const remote = await session.workspaceGitService.resolveRepoRemoteUrl(cwd);
        const location = remote && parseGitRemoteLocation(remote);
        const parts = location?.path.split("/") ?? [];
        if (parts.length < 2 || parts.length > 20 || !parts.every((part) => segment.test(part))) return respond({ error: "repository_mismatch" });
        const host = forgeWebHost("gitlab", resolution.host);
        const page = msg.page ?? 1;
        const createdBefore = msg.createdBefore ?? new Date().toISOString();
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(createdBefore) ||
            !Number.isFinite(Date.parse(createdBefore)) || (page > 1 && !msg.createdBefore)) return respond({ error: "invalid_page" });
        const query = new URLSearchParams({ scope: "all", order_by: "created_at", sort: "desc", created_before: createdBefore,
            per_page: String(PAGE_SIZE), page: String(page) });
        const endpoint = `projects/${encodeURIComponent(location.path)}/merge_requests?${query}`;
        const deadline = AbortSignal.timeout(20_000);
        const requestSignal = session.delivery.requestSignal;
        const signal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline;
        const entries = await readGitLab(cwd, host, endpoint, signal);
        if (!Array.isArray(entries) || entries.length > PAGE_SIZE) return respond({ error: "invalid_review_page" });
        const items = entries.map((entry) => mapMR(entry, location.path, host));
        if (new Set(items.map((item) => item.number)).size !== items.length) return respond({ error: "duplicate_review_entry" });
        return respond({ items, createdBefore, nextPage: entries.length === PAGE_SIZE ? page + 1 : null });
    } catch (error) {
        return respond({ error: error instanceof ReviewDiffError ? error.code : "forge_read_failed" });
    } finally {
        active--;
    }
}
