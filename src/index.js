// forever-status: posts to Discord when a WoW Forever realm (ruleset) goes offline or comes back online.
// Source: Blizzard's own realm-status feed (the one behind worldofwarcraft.blizzard.com/game/status),
// queried with the region slug "forever-us".

const GRAPHQL_URL = "https://worldofwarcraft.blizzard.com/en-us/graphql";
const STATUS_PAGE_URL = "https://worldofwarcraft.blizzard.com/en-us/game/status/us";
const OPERATION = "GetRealmStatusData";
// Blizzard rotates this id when they rebuild the status page. The Worker finds the new one by itself
// if both of these stop working.
const KNOWN_HASHES = [
  "e890f42a5375f136b9f9165408fb2bc372cc5f88be0b21e7dc681a70d9999c67",
  "b37e546366a58e211e922b8c96cd1ff74249f564a49029cc9737fef3300ff175",
];
const HASH_REGEX = /"GetRealmStatusData"\)[^,]*,\w*\.documentId="(\w+)"/;
const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env));
  },

  // Visiting the Worker's address shows what Blizzard reports right now, so you can check the realm name.
  async fetch(request, env) {
    const url = new URL(request.url);
    // /check runs the same check as the 2-minute schedule, right now. It only posts on a change
    // (or the one-time "Now watching" message), so visiting it can't spam the channel.
    if (url.pathname === "/check") {
      await runCheck(env);
      return json({ ran: true, state: await readState(env) });
    }
    if (url.pathname !== "/") return new Response("Not found", { status: 404 });
    try {
      const realms = await getRealms(env);
      const state = await readState(env);
      return json({ region: regionSlug(env), watching: env.REALM_NAME || "Normal", lastState: state, realms });
    } catch (err) {
      return json({ error: String(err && err.message ? err.message : err) }, 502);
    }
  },
};

export async function runCheck(env) {
  if (!env.DISCORD_WEBHOOK_URL) {
    console.log("DISCORD_WEBHOOK_URL is not set yet; skipping this check.");
    return;
  }
  const state = await readState(env);
  const realmName = (env.REALM_NAME || "Normal").trim();
  const label = env.REALM_LABEL || `WoW Forever US ${realmName} (PvE)`;
  const confirmChecks = Math.max(1, parseInt(env.CONFIRM_CHECKS || "1", 10) || 1);

  let realms;
  try {
    realms = await getRealms(env);
  } catch (err) {
    return handleFailure(env, state, label, `couldn't read Blizzard's status feed: ${err.message || err}`);
  }

  const realm = pickRealm(realms, realmName);
  if (!realm) {
    const names = realms.map((r) => r.name).join(", ") || "none";
    return handleFailure(env, state, label, `no realm named "${realmName}" in the feed (found: ${names})`);
  }

  const online = Boolean(realm.online);
  const now = new Date().toISOString();

  // Feed is working again after an outage of the bot itself.
  if (state.failures >= 3 && state.failureNotified) {
    await postDiscord(env, `ℹ️ The ${label} status bot can read Blizzard's feed again.`);
  }
  const recovered = Boolean(state.failures);
  state.failures = 0;
  state.failureNotified = false;

  // First run: record the current state and say hello, which also proves the webhook works.
  if (state.online === undefined || state.online === null) {
    state.online = online;
    state.since = now;
    state.pending = 0;
    await postDiscord(env, `👀 Now watching ${label}. It's ${online ? "Online" : "Offline"} right now.`);
    return writeState(env, state);
  }

  if (online === state.online) {
    if (state.pending || recovered) {
      state.pending = 0;
      return writeState(env, state);
    }
    return; // nothing changed; skip the write to stay well inside KV's free limits
  }

  state.pending = (state.pending || 0) + 1;
  if (state.pending < confirmChecks) return writeState(env, state);

  const downFor = state.since ? describeDuration(Date.now() - Date.parse(state.since)) : null;
  const msg = online
    ? `🟢 ${label} is back **Online**${downFor ? ` (it was down ${downFor})` : ""}.`
    : `🔴 ${label} just went **Offline**.`;
  await postDiscord(env, msg);
  state.online = online;
  state.since = now;
  state.pending = 0;
  return writeState(env, state);
}

async function handleFailure(env, state, label, reason) {
  console.log(`check failed: ${reason}`);
  if (state.failureNotified) return; // already told Discord; skip KV writes until it recovers
  state.failures = (state.failures || 0) + 1;
  // Tell Discord once if the bot itself has been blind for 3 checks in a row.
  if (state.failures >= 3 && !state.failureNotified) {
    await postDiscord(env, `⚠️ The ${label} status bot can't check the realm right now: ${reason}`);
    state.failureNotified = true;
  }
  return writeState(env, state);
}

export function pickRealm(realms, wanted) {
  const w = wanted.toLowerCase();
  return (
    realms.find((r) => (r.name || "").toLowerCase() === w) ||
    realms.find((r) => (r.slug || "").toLowerCase() === w) ||
    null
  );
}

function regionSlug(env) {
  return env.REGION_SLUG || "forever-us";
}

export async function getRealms(env) {
  const tried = new Set();
  const cached = env.STATE ? await env.STATE.get("hash") : null;
  const candidates = [cached, ...KNOWN_HASHES].filter(Boolean);

  for (const hash of candidates) {
    if (tried.has(hash)) continue;
    tried.add(hash);
    const res = await queryRealms(env, hash);
    if (res.ok) {
      if (hash !== cached && env.STATE) await env.STATE.put("hash", hash);
      return res.realms;
    }
    if (!res.staleHash) throw new Error(res.error);
  }

  // Every known id is stale: read the current one out of Blizzard's status page scripts.
  const found = await discoverHash();
  if (!found || tried.has(found)) throw new Error("Blizzard changed the status feed and the new query id wasn't found");
  const res = await queryRealms(env, found);
  if (!res.ok) throw new Error(res.error);
  if (env.STATE) await env.STATE.put("hash", found);
  return res.realms;
}

async function queryRealms(env, hash) {
  const body = {
    operationName: OPERATION,
    variables: { input: { compoundRegionGameVersionSlug: regionSlug(env) } },
    extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
  };
  const r = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      ...BROWSER_HEADERS,
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: "https://worldofwarcraft.blizzard.com",
      Referer: STATUS_PAGE_URL,
    },
    body: JSON.stringify(body),
  });
  let data;
  try {
    data = await r.json();
  } catch {
    return { ok: false, staleHash: false, error: `Blizzard answered HTTP ${r.status} without JSON` };
  }
  if (data && Array.isArray(data.errors) && data.errors.length) {
    const text = data.errors.map((e) => `${e.message || ""} ${(e.extensions && e.extensions.code) || ""}`).join("; ");
    return { ok: false, staleHash: /PersistedQuery/i.test(text), error: `Blizzard error: ${text.trim()}` };
  }
  const realms = data && data.data && (data.data.Realms || data.data.realms);
  if (!Array.isArray(realms)) return { ok: false, staleHash: false, error: `unexpected answer (HTTP ${r.status})` };
  return { ok: true, realms };
}

export async function discoverHash() {
  const page = await fetch(STATUS_PAGE_URL, { headers: BROWSER_HEADERS });
  const html = await page.text();
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)].map((m) => new URL(m[1], STATUS_PAGE_URL).toString());
  // Look at the status page's own bundle first, then the rest; stay inside Workers' subrequest limit.
  srcs.sort((a, b) => Number(/realm-status|status/i.test(b)) - Number(/realm-status|status/i.test(a)));
  for (const src of srcs.slice(0, 25)) {
    try {
      const js = await (await fetch(src, { headers: BROWSER_HEADERS })).text();
      const m = js.match(HASH_REGEX);
      if (m) return m[1];
    } catch {
      // try the next script
    }
  }
  return null;
}

async function postDiscord(env, content) {
  if (!env.DISCORD_WEBHOOK_URL) {
    console.log("DISCORD_WEBHOOK_URL is not set; would have posted:", content);
    return;
  }
  const r = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, username: env.BOT_NAME || "Forever Realm Status", allowed_mentions: { parse: [] } }),
  });
  if (!r.ok) console.log(`Discord webhook answered HTTP ${r.status}: ${await r.text()}`);
}

async function readState(env) {
  if (!env.STATE) return {};
  return (await env.STATE.get("state", "json")) || {};
}

async function writeState(env, state) {
  if (env.STATE) await env.STATE.put("state", JSON.stringify(state));
}

export function describeDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), { status, headers: { "Content-Type": "application/json" } });
}
