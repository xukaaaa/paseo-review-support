// Shared, conservative remote identity parser for the native RPC and the stock-daemon plugin.
export function parseGitRemoteLocation(remote) {
    if (typeof remote !== "string") return null;
    const value = remote.trim();
    const scp = !value.includes("://") && /^[^@\s]+@([a-z0-9.-]+):([^\n]+)$/iu.exec(value);
    let host, path;
    if (scp) { [, host, path] = scp; }
    else {
        try {
            const url = new URL(value);
            if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol) || url.search || url.hash) return null;
            host = url.hostname;
            path = decodeURIComponent(url.pathname);
        } catch { return null; }
    }
    host = host.toLowerCase();
    path = path.replace(/^\/+|\/+$/gu, "").replace(/\.git$/u, "");
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(host) || !path) return null;
    return { host, path };
}

export function forgeWebHost(forge, host) {
    const normalized = host.toLowerCase();
    if (forge === "github" && normalized === "ssh.github.com") return "github.com";
    if (forge === "gitlab" && normalized === "altssh.gitlab.com") return "gitlab.com";
    return normalized;
}
