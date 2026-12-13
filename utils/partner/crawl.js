const parseRobots = require("robots-parser");
const { secureUrl, read } = require("./access");
const cache = new Map();
const agent = "GymDrobePartnerImporter";
async function rules(source, reader = read) {
  const cached = cache.get(source.origin);
  if (cached?.expires > Date.now()) return cached;
  const url = secureUrl("/robots.txt", source.origin);
  let text = "";
  try {
    text = (
      await reader(source, url, ["text/plain"], { anonymous: true })
    ).buffer.toString();
  } catch (e) {
    if (e.httpStatus !== 404)
      throw Error(
        "Cannot confirm website crawl permission. Use an official partner feed.",
      );
  }
  const policy = parseRobots(url, text);
  const entry = { policy, expires: Date.now() + 600000, next: 0 };
  if (cache.size >= 200) cache.delete(cache.keys().next().value);
  cache.set(source.origin, entry);
  return entry;
}
async function fetchPage(source, address, types, reader = read) {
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
  return reader(source, url, types, { anonymous: true, beforeRedirect: check });
}
module.exports = { rules, fetchPage };
