/* The four ad switches — Popunder, Social bar, Native banner and the Smart
   direct link — each obey their own Enabled checkbox, independently.

   These tests drive the real /api/settings handlers against a small in-memory
   stand-in for D1, so they cover the whole path the admin panel uses:

     PUT (admin)  →  settings rows  →  GET /api/settings (public)

   What they pin down:
     1. an enabled ad with a code IS published;
     2. a flag-only save (what the checkbox sends) turns it off WITHOUT
        destroying the saved code;
     3. ticking it again publishes the same address, with no re-pasting;
     4. the four switches are independent in any combination;
     5. the public payload never carries the address of a disabled ad;
     6. a save drops the public settings cache entry immediately;
     7. the public snapshot (the path almost every request takes) carries the
        Smart direct link at all.
*/

import test from "node:test";
import assert from "node:assert/strict";

import { onRequestGet, onRequestPut } from "../api/settings.js";
import { publicSettings } from "../_lib/db.js";
import { settingsFromMap } from "../_lib/catalogue-cache.js";
import { createSessionToken } from "../_lib/auth.js";
import { readFileSync } from "node:fs";

const ORIGIN = "https://bootymansion.com";

/* ---- a D1 stand-in ------------------------------------------------------ */
/* Only the statements the settings path actually runs. Anything else (the
   catalogue) reads as empty, which is exactly what SETTINGS_ONLY expects. */
function fakeDb(initial = {}) {
  const rows = new Map(Object.entries(initial));

  const db = {
    rows,
    async batch(list) {
      for (const statement of list) {
        const inner = statement.__statement;
        if (inner) apply(inner);
      }
      return [];
    },
    prepare(sql) {
      const statement = { sql, args: [] };
      const api = {
        bind(...args) {
          statement.args = args;
          return api;
        },
        async run() { return apply(statement); },
        async all() { return apply(statement); },
        async first() { return (apply(statement).results || [])[0] || null; },
        /* batch() needs the statement behind the bound wrapper. */
        __statement: statement
      };
      return api;
    }
  };

  function apply(statement) {
    const sql = String(statement.sql || "");
    const args = statement.args || [];

    if (/^\s*SELECT key,\s*value FROM settings/i.test(sql)) {
      let entries = [...rows.entries()];
      if (/WHERE key = \?/i.test(sql) && !/LIKE/i.test(sql)) {
        entries = entries.filter(([key]) => key === args[0]);
      } else if (/LIKE \?/i.test(sql)) {
        const prefix = String(args[1] || "").replace(/%$/, "");
        entries = entries.filter(([key]) => key === args[0] || key.startsWith(prefix));
      }
      return { results: entries.map(([key, value]) => ({ key, value })) };
    }
    if (/^\s*SELECT value FROM settings WHERE key = \?/i.test(sql)) {
      const value = rows.get(args[0]);
      return { results: value === undefined ? [] : [{ value }] };
    }
    if (/^\s*INSERT INTO settings/i.test(sql)) {
      const key = String(args[0]);
      if (/CAST\(CAST\(value AS INTEGER\)|\+\s*1/i.test(sql)) {
        rows.set(key, String(Number(rows.get(key) || 0) + 1));
      } else {
        rows.set(key, args[1] == null ? "" : String(args[1]));
      }
      return { results: [], success: true };
    }
    if (/^\s*DELETE FROM settings WHERE key = \?/i.test(sql)) {
      rows.delete(args[0]);
      return { results: [], success: true };
    }
    if (/COUNT\(\*\) AS total FROM videos/i.test(sql)) return { results: [{ total: 0 }] };
    if (/FROM videos/i.test(sql)) return { results: [] };
    return { results: [] };
  }

  return db;
}

/* ---- a Cache stand-in (for the purge test) ------------------------------ */
function fakeCache() {
  const store = new Map();
  return {
    deleted: [],
    async match(request) {
      const hit = store.get(String(request.url));
      return hit ? hit.clone() : undefined;
    },
    async put(request, response) {
      store.set(String(request.url), response.clone());
    },
    async delete(request) {
      this.deleted.push(String(request.url));
      return store.delete(String(request.url));
    }
  };
}

/* ---- request helpers ---------------------------------------------------- */
async function adminHeaders(env, extra = {}) {
  return {
    cookie: `admin_session=${await createSessionToken(env)}`,
    "x-requested-with": "admin",
    "content-type": "application/json",
    origin: ORIGIN,
    ...extra
  };
}

function makeEnv(db) {
  return { DB: db, ADMIN_PASSWORD: "test-password" };
}

async function save(env, body) {
  const request = new Request(`${ORIGIN}/api/settings`, {
    method: "PUT",
    headers: await adminHeaders(env),
    body: JSON.stringify(body)
  });
  const response = await onRequestPut({ request, env });
  assert.equal(response.status, 200, `PUT failed: ${await response.clone().text()}`);
  return (await response.json()).settings;
}

async function publicSettingsNow(env) {
  const request = new Request(`${ORIGIN}/api/settings`, { headers: { accept: "application/json" } });
  const response = await onRequestGet({ request, env });
  assert.equal(response.status, 200);
  return (await response.json()).settings;
}

async function adminSettingsNow(env) {
  const request = new Request(`${ORIGIN}/api/settings?admin=1`, {
    headers: { cookie: `admin_session=${await createSessionToken(env)}` }
  });
  const response = await onRequestGet({ request, env });
  assert.equal(response.status, 200);
  return (await response.json()).settings;
}

const SUBS = [
  ["popunder", "Popunder"],
  ["socialBar", "Social bar"],
  ["nativeBanner", "Native banner"]
];

function codeFor(slot) {
  return slot === "nativeBanner"
    ? '<div id="ad-native-box"></div><script src="https://placeholder.bootymansion.com/ads/native.js"></script>'
    : `<script src="https://placeholder.bootymansion.com/ads/${slot}.js"></script>`;
}
function srcFor(slot) {
  return `https://placeholder.bootymansion.com/ads/${slot === "nativeBanner" ? "native" : slot}.js`;
}

/* ---- 1. what the server stores and publishes ---------------------------- */
for (const [slot, label] of SUBS) {
  test(`${label}: enabled with a code is published, disabled publishes nothing`, async () => {
    const env = makeEnv(fakeDb());

    await save(env, { ads: { [slot]: { code: codeFor(slot), enabled: true } } });
    let published = await publicSettingsNow(env);
    assert.equal(published.ads[slot].enabled, true, "an enabled ad must be published");
    assert.equal(published.ads[slot].src, srcFor(slot), "the saved address must be published");

    /* What the panel's checkbox sends when it is unticked: the flag only. */
    await save(env, { ads: { [slot]: { enabled: false } } });
    published = await publicSettingsNow(env);
    assert.equal(published.ads[slot].enabled, false, "a disabled ad must not be enabled");
    assert.equal(published.ads[slot].src, "", "THE DISABLED AD'S ADDRESS MUST NOT BE SENT");
    assert.deepEqual(published.ads[slot].attrs, {}, "no kept attributes either");

    /* The code is still in the database, for the admin. */
    const admin = await adminSettingsNow(env);
    assert.equal(admin.ads[slot].enabled, false);
    assert.equal(admin.ads[slot].src, srcFor(slot), "the code must stay saved while the switch is off");

    /* Ticking it again republishes the same address with no re-pasting. */
    await save(env, { ads: { [slot]: { enabled: true } } });
    published = await publicSettingsNow(env);
    assert.equal(published.ads[slot].enabled, true);
    assert.equal(published.ads[slot].src, srcFor(slot), "ticking again must bring the saved address back");
  });
}

test("an ad with no saved code is never published, even when ticked", async () => {
  const env = makeEnv(fakeDb());
  await save(env, { ads: { popunder: { enabled: true } } });
  const published = await publicSettingsNow(env);
  assert.equal(published.ads.popunder.enabled, false);
  assert.equal(published.ads.popunder.src, "");
});

test("a code that is typed away still clears the ad (Clear keeps working)", async () => {
  const env = makeEnv(fakeDb());
  await save(env, { ads: { socialBar: { code: codeFor("socialBar"), enabled: true } } });
  /* The Clear button / an emptied box sends code:"" — that must really clear. */
  await save(env, { ads: { socialBar: { code: "", enabled: false } } });
  const admin = await adminSettingsNow(env);
  assert.equal(admin.ads.socialBar.src, "", "Clear must empty the saved code");
  const published = await publicSettingsNow(env);
  assert.equal(published.ads.socialBar.enabled, false);
});

/* ---- 2. independence in any combination -------------------------------- */
test("all on, then two off with one on, then only one on", async () => {
  const env = makeEnv(fakeDb());
  for (const [slot] of SUBS) {
    await save(env, { ads: { [slot]: { code: codeFor(slot), enabled: true } } });
  }
  await save(env, { smartLinkUrl: "https://placeholder.bootymansion.com/go", smartLinkEnabled: true, smartLinkMinutes: 3 });

  let published = await publicSettingsNow(env);
  for (const [slot] of SUBS) assert.equal(published.ads[slot].enabled, true, `${slot} should be on`);
  assert.equal(published.smartLink.enabled, true, "the Smart direct link should be on");

  /* Two off, the other two on — every combination must be independent. */
  const off = ["popunder", "nativeBanner"];
  for (const slot of off) await save(env, { ads: { [slot]: { enabled: false } } });
  await save(env, { smartLinkEnabled: false });

  published = await publicSettingsNow(env);
  for (const [slot] of SUBS) {
    const shouldRun = !off.includes(slot);
    assert.equal(published.ads[slot].enabled, shouldRun, `${slot} enabled=${published.ads[slot].enabled}`);
    assert.equal(published.ads[slot].src, shouldRun ? srcFor(slot) : "", `${slot} src`);
  }
  assert.equal(published.ads.socialBar.enabled, true, "the untouched ad keeps running");
  assert.equal(published.smartLink.enabled, false, "the Smart direct link is off");
  assert.equal(published.smartLink.url, "", "and its address is not published");

  /* All four off. */
  for (const [slot] of SUBS) await save(env, { ads: { [slot]: { enabled: false } } });
  published = await publicSettingsNow(env);
  for (const [slot] of SUBS) {
    assert.equal(published.ads[slot].enabled, false);
    assert.equal(published.ads[slot].src, "");
  }
  assert.equal(published.smartLink.enabled, false);

  /* Only one back on: it returns with its ORIGINAL address, nothing else does. */
  await save(env, { ads: { nativeBanner: { enabled: true } } });
  published = await publicSettingsNow(env);
  assert.equal(published.ads.nativeBanner.enabled, true);
  assert.equal(published.ads.nativeBanner.src, srcFor("nativeBanner"));
  assert.equal(published.ads.popunder.enabled, false);
  assert.equal(published.ads.socialBar.enabled, false);
});

test("the Smart direct link keeps its address while it is switched off", async () => {
  const env = makeEnv(fakeDb());
  await save(env, { smartLinkUrl: "https://placeholder.bootymansion.com/go", smartLinkEnabled: true, smartLinkMinutes: 5 });
  await save(env, { smartLinkEnabled: false });

  const published = await publicSettingsNow(env);
  assert.equal(published.smartLink.enabled, false);
  assert.equal(published.smartLink.url, "", "the address must not be published while it is off");

  const admin = await adminSettingsNow(env);
  assert.equal(admin.smartLink.url, "https://placeholder.bootymansion.com/go", "the address stays saved");

  await save(env, { smartLinkEnabled: true });
  const back = await publicSettingsNow(env);
  assert.equal(back.smartLink.enabled, true);
  assert.equal(back.smartLink.url, "https://placeholder.bootymansion.com/go");
});

/* ---- 3. the public snapshot path carries the Smart direct link ---------- */
test("the settings snapshot publishes the Smart direct link (not just readSettings)", () => {
  const map = {
    ad_popunder_enabled: "1",
    ad_popunder_src: "https://placeholder.bootymansion.com/ads/popunder.js",
    ad_socialbar_enabled: "0",
    ad_socialbar_src: "https://placeholder.bootymansion.com/ads/socialBar.js",
    smart_direct_enabled: "1",
    smart_direct_url: "https://placeholder.bootymansion.com/go",
    smart_direct_minutes: "7"
  };
  const published = publicSettings(settingsFromMap(map));
  assert.equal(published.smartLink.enabled, true, "the snapshot lost the Smart direct link before this fix");
  assert.equal(published.smartLink.url, "https://placeholder.bootymansion.com/go");
  assert.equal(published.smartLink.minutes, 7);
  assert.equal(published.ads.popunder.enabled, true);
  assert.equal(published.ads.socialBar.enabled, false);
  assert.equal(published.ads.socialBar.src, "", "a disabled ad is stripped here too");
});

/* ---- 4. a save busts the public cache ---------------------------------- */
test("saving drops the public settings cache entry immediately", async () => {
  const cache = fakeCache();
  const previous = globalThis.caches;
  globalThis.caches = { default: cache };
  try {
    const env = makeEnv(fakeDb());
    await save(env, { ads: { popunder: { code: codeFor("popunder"), enabled: true } } });

    /* Prime the edge entry, exactly as a visitor's page load does. */
    const before = await publicSettingsNow(env);
    assert.equal(before.ads.popunder.enabled, true);

    /* Untick: the save must remove the entry rather than wait for s-maxage. */
    cache.deleted.length = 0;
    await save(env, { ads: { popunder: { enabled: false } } });
    assert.ok(
      cache.deleted.includes(`${ORIGIN}/api/settings`),
      `expected the public settings entry to be purged, saw: ${cache.deleted.join(", ") || "nothing"}`
    );

    const after = await publicSettingsNow(env);
    assert.equal(after.ads.popunder.enabled, false, "a cache hit would still say enabled here");
    assert.equal(after.ads.popunder.src, "");
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

/* ---- 5. the admin never loses the code by saving the flag -------------- */
test("a flag-only save leaves every other slot untouched", async () => {
  const env = makeEnv(fakeDb());
  for (const [slot] of SUBS) {
    await save(env, { ads: { [slot]: { code: codeFor(slot), enabled: true } } });
  }
  await save(env, { ads: { socialBar: { enabled: false } } });

  const admin = await adminSettingsNow(env);
  assert.equal(admin.ads.socialBar.enabled, false);
  assert.equal(admin.ads.socialBar.src, srcFor("socialBar"), "social bar keeps its code");
  assert.equal(admin.ads.popunder.src, srcFor("popunder"), "popunder untouched");
  assert.equal(admin.ads.nativeBanner.src, srcFor("nativeBanner"), "native untouched");
  assert.equal(admin.ads.nativeBanner.containerId, "ad-native-box", "the native container id survives");
});

/* The panel is an HTML page, so the wiring that matters (which button saves
   what) is checked against its source. Each assertion names the behaviour it
   protects; the button-by-button run lives in the PR's smoke notes. */
test("the admin panel saves each switch on its own, without its code box", () => {
  const html = readFileSync(new URL("../../admin/index.html", import.meta.url), "utf8");

  // 1. All four switches save the moment they change — three ad cards by field,
  //    the Smart direct link by id.
  assert.ok(
    html.includes('$(field.enabled)?.addEventListener("change", () => saveAdSlot(slot, { auto: true }))'),
    "the three ad switches must auto-save on change"
  );
  assert.ok(
    html.includes('$("#smart-direct-enabled")?.addEventListener("change", () => saveSmartLink({ auto: true }))'),
    "the Smart direct link switch must auto-save on change"
  );

  // 2. A code box is sent only when it was edited (or Clear): an untouched,
  //    empty box must not be read by the server as "clear this ad".
  assert.match(html, /const edited = Boolean\(box && box\.dataset\.dirty\);/);
  assert.match(html, /if \(!clear && edited\) entry\.code = box\.value;/);
  assert.ok(
    !/body\.ads\[slot\] = clear\s*\?\s*\{ code: "", enabled: false \}\s*: \{ code: box \? box\.value : ""/.test(html),
    "the old always-send-the-box payload must be gone"
  );

  // 3. The three states the status line may show come from one helper.
  for (const text of ["Off (code saved)", "Active: ${src}", "Nothing set, ad is off"]) {
    assert.ok(html.includes(text), `status wording missing: ${text}`);
  }

  // 4. The bottom "Save settings" carries the three ad flags (never their code).
  assert.match(
    html,
    /ads:\s*\{[\s\S]{0,400}?popunder:\s*\{\s*enabled:[\s\S]{0,400}?nativeBanner:\s*\{\s*enabled:/,
    "the bottom Save must send the ad flags"
  );
  const bottom = html.match(/ads:\s*\{([\s\S]{0,400}?)\}\s*\n\s*\};/);
  assert.ok(!/code:/.test(bottom ? bottom[1] : ""), "the bottom Save must never send ad code");
});
