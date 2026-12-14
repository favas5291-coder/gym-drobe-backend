const { secureUrl } = require("./access");
const { fetchPage } = require("./crawl");

function catalogueLinks(html, pageUrl, origin) {
  const links = new Set();
  for (const [tag] of html.matchAll(/<(?:a|link)\b[^>]{1,2048}>/gi)) {
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    let url;
    try {
      url = new URL(
        secureUrl(new URL(href.replaceAll("&amp;", "&"), pageUrl), origin),
      );
    } catch {
      continue;
    }
    if (
      /\brel=["']next["']/i.test(tag) ||
      /\/(?:collections?|categories|category|shop|products?|p)(?:\/|$)/i.test(
        url.pathname,
      )
    )
      links.add(url.href);
  }
  return [...links];
}

async function collectionPage(source, state, reader, structured) {
  const url = state.pending.shift();
  const result = await fetchPage(
    source,
    url,
    ["text/html", "application/xhtml+xml"],
    reader,
  );
  const html = result.buffer.toString();
  state.seen.push(url);
  const known = new Set([...state.seen, ...state.pending]);
  for (const link of catalogueLinks(html, url, source.origin)) {
    if (!known.has(link)) state.pending.push(link);
  }
  if (state.pending.length + state.seen.length > 10000)
    throw Error(
      "Collection traversal limit reached. Connect a paginated partner feed.",
    );
  let rows = structured(html, url);
  if (!rows.length && (!result.url || result.url === url) &&
    /\/(?:products?|p)\/[^/]+\/?$/i.test(new URL(url).pathname))
    rows = await require("./renderedPage").inspect(html, url, source, structured);
  if (!state.pending.length && state.seen.length === 1 && !rows.length)
    throw Error(
      "No product sitemap or accessible collection links. Connect an authorized product feed.",
    );
  return { rows, next: state.pending.length ? JSON.stringify(state) : null };
}
module.exports = { collectionPage, catalogueLinks };
