import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { publicSettings, readSettings, writeSettings } from "../_lib/db.js";
import { onRequestPut, smartLinkPatch } from "../api/settings.js";

/* ---- validation ---------------------------------------------------------- */

test("an https Smart direct link saves cleanly", () => {
  const out = smartLinkPatch({
    smartLinkUrl: "https://bootymansion.com/terms.html",
    smartLinkEnabled: true,
    smartLinkMinutes: 30
  });
  assert.ok(out.patch, out.error);
  assert.equal(out.patch.smartDirectUrl, "https://bootymansion.com/terms.html");
  assert.equal(out.patch.smartDirectEnabled, "1");
  assert.equal(out.patch.smartDirectMinutes, "30");
});

test("http, javascript:, data: and garbage links are refused with a clear message", () => {
  for (const url of [
    "http://bootymansion.com/x",
    "javascript:alert(1)",
    "data:text/html,hello",
    "not a url",
    "ftp://bootymansion.com/x"
  ]) {
    const out = smartLinkPatch({ smartLinkUrl: url });
    assert.ok(out.error, url);
    assert.match(out.error, /https/i, url);
    assert.equal(out.patch, undefined, url);
  }
});

test("links over 2000 characters are refused", () => {
  const out = smartLinkPatch({ smartLinkUrl: `https://bootymansion.com/${"a".repeat(2000)}` });
  assert.ok(out.error);
  assert.match(out.error, /2000 characters/);
});

test("an empty link saves as nothing set and switches the feature off", () => {
  const out = smartLinkPatch({ smartLinkUrl: "  ", smartLinkEnabled: true });
  assert.ok(out.patch);
  assert.equal(out.patch.smartDirectUrl, "");
  assert.equal(out.patch.smartDirectEnabled, "0");
});

test("the minutes value must be a whole number of minutes", () => {
  assert.equal(smartLinkPatch({ smartLinkMinutes: 0 }).patch.smartDirectMinutes, "0");
  assert.equal(smartLinkPatch({ smartLinkMinutes: 525600 }).patch.smartDirectMinutes, "525600");
  for (const minutes of [-1, 1.5, "abc", 525601]) {
    const out = smartLinkPatch({ smartLinkMinutes: minutes });
    assert.ok(out.error, String(minutes));
    assert.match(out.error, /whole number/i, String(minutes));
  }
});

test("the enabled flag accepts the same shapes as the ad toggles", () => {
  assert.equal(smartLinkPatch({ smartLinkEnabled: true }).patch.smartDirectEnabled, "1");
  assert.equal(smartLinkPatch({ smartLinkEnabled: "true" }).patch.smartDirectEnabled, "1");
  assert.equal(smartLinkPatch({ smartLinkEnabled: 1 }).patch.smartDirectEnabled, "1");
  assert.equal(smartLinkPatch({ smartLinkEnabled: false }).patch.smartDirectEnabled, "0");
});

/* ---- public payload ------------------------------------------------------ */

const publicShape = (smartLink) => publicSettings({ siteName: "x", telegramUrl: "", camGirlsUrl: "", smartLink });

test("the public settings publish the link only while it is enabled and https", () => {
  const active = publicShape({ enabled: true, url: "https://bootymansion.com/terms.html", minutes: 30 });
  assert.deepEqual(active.smartLink, {
    enabled: true,
    url: "https://bootymansion.com/terms.html",
    minutes: 30
  });

  const disabled = publicShape({ enabled: false, url: "https://bootymansion.com/terms.html", minutes: 30 });
  assert.deepEqual(disabled.smartLink, { enabled: false, url: "", minutes: 30 });

  const empty = publicShape({ enabled: true, url: "", minutes: 0 });
  assert.deepEqual(empty.smartLink, { enabled: false, url: "", minutes: 0 });

  /* Even a poisoned stored value never publishes a non-https address. */
  const poisoned = publicShape({ enabled: true, url: "javascript:alert(1)", minutes: 0 });
  assert.deepEqual(poisoned.smartLink, { enabled: false, url: "", minutes: 0 });
});

test("minutes always come through as a non-negative whole number", () => {
  assert.equal(publicShape({ enabled: true, url: "https://bootymansion.com/x", minutes: -5 }).smartLink.minutes, 0);
  assert.equal(publicShape({ enabled: true, url: "https://bootymansion.com/x", minutes: 2.7 }).smartLink.minutes, 2);
});

/* ---- storage round-trip -------------------------------------------------- */

test("the three keys round-trip through the settings store", async () => {
  const rows = [];
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              sql,
              args,
              async run() {
                if (/INSERT INTO settings/i.test(sql)) rows.push({ key: args[0], value: args[1] });
                return {};
              },
              async all() {
                return { results: rows.map((row) => ({ ...row })) };
              },
              async first() {
                return null;
              }
            };
          },
          async all() {
            return { results: rows.map((row) => ({ ...row })) };
          }
        };
      },
      async batch(statements) {
        for (const statement of statements) await statement.run();
        return [];
      }
    }
  };

  await writeSettings(env, {
    smartDirectUrl: "https://bootymansion.com/terms.html",
    smartDirectEnabled: "1",
    smartDirectMinutes: "45"
  });
  const settings = await readSettings(env);
  assert.deepEqual(settings.smartLink, {
    enabled: true,
    url: "https://bootymansion.com/terms.html",
    minutes: 45
  });
  /* The legacy raw-HTML keys are NOT used — they are deleted on ad saves. */
  assert.equal(rows.some((row) => row.key === "ad_smartlink_url"), false);
  assert.equal(rows.some((row) => row.key === "smart_direct_url"), true);
});

/* ---- the admin panel ----------------------------------------------------- */

test("the big Save settings button also saves the Smart direct link", () => {
  /* The live-site failure this pins: the panel LOOKS saved (the fields hold
     what was typed) while the server never received it. The main settings
     form must send the smart-link fields, so the obvious button saves the
     whole panel — and the status line always shows the SERVER's state. */
  const adminHtml = readFileSync(new URL("../../admin/index.html", import.meta.url), "utf8");
  const anchor = adminHtml.indexOf('$("#settings-form")');
  assert.ok(anchor > 0, "the settings form handler must exist");
  const handler = adminHtml.slice(anchor, anchor + 2200);
  assert.match(handler, /smartLinkUrl/);
  assert.match(handler, /smartLinkEnabled/);
  assert.match(handler, /smartLinkMinutes/);
  /* The card's own Save/Clear buttons stay wired as well. */
  assert.match(adminHtml, /smart-direct-save/);
  assert.match(adminHtml, /smart-direct-clear/);
  /* And the status line is filled from the server response (fillSmartLink). */
  assert.match(adminHtml, /fillSmartLink\(settings\.smartLink\)/);
});

/* ---- the route itself ---------------------------------------------------- */

test("saving without an admin session is refused before anything is stored", async () => {
  const request = new Request("https://bootymansion.com/api/settings", {
    method: "PUT",
    headers: { "content-type": "application/json", "x-requested-with": "admin" },
    body: JSON.stringify({ smartLinkUrl: "https://bootymansion.com/terms.html" })
  });
  let touched = false;
  const env = {
    DB: new Proxy({}, {
      get() {
        touched = true;
        throw new Error("the database must not be touched without a session");
      }
    })
  };
  const response = await onRequestPut({ request, env });
  assert.equal(response.status, 401);
  assert.equal(touched, false);
});
