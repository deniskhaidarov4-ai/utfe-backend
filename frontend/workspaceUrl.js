// workspaceUrl.js — the one way to build a link to a workspace.
//
// The app is served two ways on a dev host: test mode (fake local backend) and the
// real dev Firebase project, chosen by `?cloud=1`. A link that rebuilds itself as
// `pathname?workspace=<id>` throws that flag away, so the page reloads into test
// mode: dev@localhost, cloud sync disabled, and a shared link that shows no real
// workspace. The same is true for `?dev=1`. Keep the whole query and change only
// the workspace id.
export function workspaceHref(id, base) {
    const url = new URL(base || (typeof location !== 'undefined' ? location.href : 'http://localhost/'));
    if (id) url.searchParams.set('workspace', id);
    else url.searchParams.delete('workspace');
    return url.pathname + url.search;
}

export function shareHref(id, base) {
    const url = new URL(workspaceHref(id, base), base || (typeof location !== 'undefined' ? location.href : 'http://localhost/'));
    return url.href;
}
