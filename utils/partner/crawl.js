const parseRobots = require("robots-parser");
const { secureUrl, read } = require("./access");
const cache = new Map();
const loading = new Map();
const agent = "GymDrobePartnerImporter";
async function rules(source, reader = read) {
  const cached = cache.get(source.origin);
  if (cached?.expires > Date.now()) return cached;
  // Multiple independent consumers may need the same public origin on
  // startup. Use a single policy and a shared crawl-delay reservation clock.
  const pending = loading.get(source.origin);
  if (pending) return pending;
  const probe = loadRules(source, reader);
  loading.set(source.origin, probe);
  try {
    return await probe;
  } finally {
    loading.delete(source.origin);
  }
}
async function loadRules(source, reader) {
  const url = secureUrl("/robots.txt", source.origin);
  let text = "";
  try {
    const result = await reader(source, url, ["text/plain"], { anonymous: true });
    text = result.buffer.toString();
    if ((result.type && result.type !== "text/plain") || /^\s*</.test(text) ||
        (text.trim() && !/^\s*(?:user-agent\s*:|sitemap\s*:|#)/im.test(text)))
      throw Error("Unrecognised website policy.");
  } catch (e) {
    if (e.httpStatus !== 404) {
      const transient = e.retryAfterMs != null || e.httpStatus >= 500 ||
        [408,429].includes(e.httpStatus) ||
        /timed? ?out|temporar|network|ECONN|EAI_AGAIN|ENOTFOUND|aborted/i.test(e.message);
      throw Object.assign(Error("Cannot confirm website crawl permission. Use an official partner feed."), {
        code: transient ? "POLICY_DELAY" : "POLICY_UNKNOWN",
        httpStatus: e.httpStatus, retryAfterMs: e.retryAfterMs,
      });
    }
  }
  const policy = parseRobots(url, text);
  const entry = { policy, expires: Date.now() + 600000, next: cache.get(source.origin)?.next || 0 };
  if (cache.size >= 200) cache.delete(cache.keys().next().value);
  cache.set(source.origin, entry);
  return entry;
}
async function fetchPage(source, address, types, reader = read, etag) {
  const url = secureUrl(address, source.origin);
  const entry = await rules(source, reader);
  function check(destination) {
    if (
      entry.policy.isAllowed(secureUrl(destination, source.origin), agent) ===
      false
    )
      throw Object.assign(Error("Partner robots policy excludes this page. Configure an authorized feed."), {code:"ROBOTS_DENIED"});
  }
  check(url);
  const delay = Math.max(1000, (entry.policy.getCrawlDelay(agent) || 0) * 1000);
  if (delay > 30000)
    throw Error(
      "Partner crawl delay requires slower access. Use an approved feed.",
    );
  const start = Math.max(Date.now(), entry.next);
  entry.next = start + delay;
  if (start > Date.now())
    await new Promise((resolve) => setTimeout(resolve, start - Date.now()));
  return reader(source, url, types, { anonymous: true, beforeRedirect: check, ...(etag ? { etag } : {}) });
}
module.exports = { rules, fetchPage };
