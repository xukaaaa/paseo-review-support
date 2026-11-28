import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { forgeWebHost, parseGitRemoteLocation } from "./git-remote.mjs";

const exec = promisify(execFile);
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/u;
const SHA = /^[a-f0-9]{40}$/iu;
const PAGE_SIZE = 50;
const MAX_FILES = 150;
const MAX_FILE_PATCH = 96 * 1024;
const MAX_PATCHES = 512 * 1024;
let active = 0;

export class ReviewDiffError extends Error {
    constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new ReviewDiffError(code); };
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

export function identity(raw) {
    try {
        const url = new URL(raw);
        // These URLs only identify a review; the daemon never opens them as fetch targets.
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
        const gh = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)\/?$/u.exec(url.pathname);
        const gl = /^\/(.+)\/-\/merge_requests\/([1-9]\d*)\/?$/u.exec(url.pathname);
        if (!gh && !gl) return null;
        const project = gh ? `${gh[1]}/${gh[2]}` : gl[1];
        const number = Number(gh ? gh[3] : gl[2]);
        const parts = project.split("/");
        if (parts.length < 2 || parts.length > 20 || !parts.every((part) => SEGMENT.test(part)) || !Number.isSafeInteger(number)) return null;
        return { host: url.hostname.toLowerCase(), port: url.port, forge: gh ? "github" : "gitlab", project, number };
    } catch { return null; }
}

async function read(cwd, host, endpoint, signal) {
    try {
        const { stdout } = await exec("gh", ["api", "--hostname", host, "--method", "GET", endpoint], {
            cwd, signal, maxBuffer: 8 * 1024 * 1024, shell: false,
            env: { ...process.env, GH_PROMPT_DISABLED: "1" },
        });
        return JSON.parse(stdout);
    } catch (error) {
        if (error?.code === "ENOENT") fail("missing_cli");
        if (signal.aborted) fail("timeout");
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") fail("too_large");
        fail("forge_read_failed");
    }
}

export async function readGitLab(cwd, host, endpoint, signal) {
    try {
        const { stdout } = await exec("glab", ["api", "--hostname", host, "--method", "GET", endpoint], {
            cwd, signal, maxBuffer: 8 * 1024 * 1024, shell: false,
            env: { ...process.env, GLAB_PROMPT_DISABLED: "1" },
        });
        return JSON.parse(stdout);
    } catch (error) {
        if (signal.aborted) fail("timeout");
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") fail("too_large");
        if (error?.code !== "ENOENT") fail("forge_read_failed");
        if (host !== "gitlab.com") fail("missing_cli");
    }
    // Public GitLab.com repos can be read without installing glab. Never forward a token
    // or follow redirects on this route; self-managed and private repos use host credentials.
    const response = await fetch(`https://gitlab.com/api/v4/${endpoint}`, { signal, redirect: "error" });
    if (!response.ok || !response.body) {
        await response.body?.cancel();
        if ([401, 403, 404].includes(response.status)) fail("missing_cli");
        fail("forge_read_failed");
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 8 * 1024 * 1024) fail("too_large");
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sameProject(first, second, forge) {
    return forge === "github" ? first.toLowerCase() === second.toLowerCase() : first === second;
}

export function assertReviewIdentity(raw, target) {
    if (typeof raw !== "string") fail("review_url_missing");
    const canonical = identity(raw);
    if (!canonical || canonical.forge !== target.forge) fail("review_url_invalid");
    // Accept the forge's own web port. A caller-supplied port must agree with it,
    // and is never passed to the CLI or used to make a network request.
    if (canonical.host !== target.host || (target.port && canonical.port !== target.port)) fail("review_host_mismatch");
    if (!sameProject(canonical.project, target.project, target.forge)) fail("review_project_mismatch");
    if (canonical.number !== target.number) fail("review_number_mismatch");
}

async function snapshot(get, target, endpoint) {
    const value = await get(endpoint);
    const gitlab = target.forge === "gitlab";
    assertReviewIdentity(gitlab ? value?.web_url : value?.html_url, target);

    const shas = gitlab ? [value?.diff_refs?.base_sha, value?.diff_refs?.start_sha, value?.diff_refs?.head_sha] : [value?.base?.sha, value?.head?.sha];
    if (!shas.every((sha) => typeof sha === "string" && SHA.test(sha))) fail("review_revision_unavailable");
    if (!gitlab && !isCount(value.changed_files)) fail("invalid_response");
    const changes = gitlab ? value.changes_count : String(value.changed_files);
    const count = typeof changes === "string" && /^\d+$/u.test(changes) && isCount(Number(changes)) ? Number(changes) : null;
    return { revision: shas.join(":"), count, incomplete: typeof changes === "string" && changes.endsWith("+") };
}

function gitLabEntry(entry) {
    const { old_path: oldPath, new_path: path, new_file, deleted_file, renamed_file, diff, collapsed, too_large } = entry ?? {};
    const status = new_file ? "added" : deleted_file ? "removed" : renamed_file ? "renamed" : "modified";
    const unavailable = collapsed || too_large || typeof diff !== "string" || !diff.startsWith("@@ ") || Buffer.byteLength(diff) > MAX_FILE_PATCH;
    const counts = unavailable ? null : countGitLabPatch(diff);
    return { path, previousPath: renamed_file ? oldPath : undefined, status,
        additions: counts?.additions ?? null, deletions: counts?.deletions ?? null, patch: counts ? diff : null };
}

function countGitLabPatch(patch) {
    let old = 0, next = 0, additions = 0, deletions = 0, hunk = false;
    for (const line of patch.split("\n")) {
        if (line.startsWith("@@ ")) {
            if (old || next) return null;
            const range = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(line);
            if (!range) return null;
            [old, next] = [Number(range[1] ?? 1), Number(range[2] ?? 1)];
            hunk = true;
        } else if (line.startsWith("-")) { old--; deletions++; }
        else if (line.startsWith("+")) { next--; additions++; }
        else if (line.startsWith(" ")) { old--; next--; }
        else if (line !== "" && line !== "\\ No newline at end of file") return null;
        if (old < 0 || next < 0) return null;
    }
    return hunk && old === 0 && next === 0 ? { additions, deletions } : null;
}

function usablePatch(patch, additions, deletions) {
    if (typeof patch !== "string" || !patch.startsWith("@@ ") || Buffer.byteLength(patch) > MAX_FILE_PATCH) return null;
    let a = 0, d = 0;
    for (const line of patch.split("\n")) {
        if (line.startsWith("+")) a++;
        if (line.startsWith("-")) d++;
    }
    return a === additions && d === deletions ? patch : null;
}

export async function handleForgeReviewDiff(session, msg) {
    const respond = (result) => session.emit({ type: "forge.review_diff.response", payload: { requestId: msg.requestId, ...result } });
    if (active >= 4) return respond({ error: "busy" });
    active++;
    try {
        const target = identity(msg.url);
        if (!target) fail("unsupported_review");
        const project = await session.projectRegistry.get(msg.projectId);
        if (!project || project.kind !== "git") fail("unknown_project");
        const cwd = project.rootPath;
        const remote = await session.workspaceGitService.resolveRepoRemoteUrl(cwd);
        const location = remote && parseGitRemoteLocation(remote);
        // Resolve and authorize from the registered project, not from a client-supplied cwd or hostname.
        if (!location || !sameProject(location.path, target.project, target.forge)) fail("repository_mismatch");
        const resolution = await session.workspaceGitService.resolveForge(cwd);
        if (resolution?.forge !== target.forge) fail("unsupported_review");
        if (forgeWebHost(target.forge, resolution.host) !== target.host) fail("repository_mismatch");
        const deadline = AbortSignal.timeout(23_000);
        const requestSignal = session.delivery.requestSignal;
        const signal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline;
        const gitlab = target.forge === "gitlab";
        const endpoint = gitlab ? `projects/${encodeURIComponent(target.project)}/merge_requests/${target.number}` : `repos/${target.project}/pulls/${target.number}`;
        const get = (path) => (gitlab ? readGitLab : read)(cwd, target.host, path, signal);
        const before = await snapshot(get, target, endpoint);
        const files = [], seen = new Set();
        let patchBytes = 0, ended = false;
        const limit = Math.min(gitlab ? MAX_FILES : before.count, MAX_FILES);
        for (let page = 1; files.length < limit; page++) {
            const entries = await get(`${endpoint}/${gitlab ? "diffs" : "files"}?per_page=${PAGE_SIZE}&page=${page}`);
            if (!Array.isArray(entries) || entries.length > PAGE_SIZE ||
                (!gitlab && entries.length !== Math.min(PAGE_SIZE, before.count - files.length))) fail("invalid_file_page");
            for (const entry of entries) {
                const file = gitlab ? gitLabEntry(entry) : {
                    path: entry?.filename, previousPath: entry?.previous_filename, status: entry?.status,
                    additions: entry?.additions, deletions: entry?.deletions, patch: usablePatch(entry?.patch, entry?.additions, entry?.deletions),
                };
                const { path, previousPath, status, additions, deletions } = file;
                if (typeof path !== "string" || !path || path.length > 4096 || seen.has(path) ||
                    (previousPath !== undefined && (typeof previousPath !== "string" || previousPath.length > 4096)) ||
                    !["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"].includes(status) ||
                    !((gitlab && additions === null && deletions === null) || (isCount(additions) && isCount(deletions)))) fail("invalid_file_entry");
                seen.add(path);
                if (file.patch) {
                    const bytes = Buffer.byteLength(JSON.stringify(file.patch));
                    if (patchBytes + bytes > MAX_PATCHES) file.patch = null;
                    else patchBytes += bytes;
                }
                files.push(file);
            }
            if (entries.length < PAGE_SIZE) { ended = true; break; }
        }
        const after = await snapshot(get, target, endpoint);
        if (before.revision !== after.revision || before.count !== after.count || before.incomplete !== after.incomplete) fail("review_changed");
        const hasMore = before.incomplete || (before.count !== null ? files.length < before.count : !ended);
        return respond({ revision: before.revision, files, hasMore });
    } catch (error) {
        return respond({ error: error instanceof ReviewDiffError ? error.code : "forge_read_failed" });
    } finally {
        active--;
    }
}
