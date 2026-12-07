"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const root = join(__dirname, "..", "src", "OpenCalendarCompanion", "wwwroot");
const source = readFileSync(join(root, "app.js"), "utf8");
const html = readFileSync(join(root, "index.html"), "utf8");
const now = new Date(2026, 11, 4, 8).getTime();

// Only the DOM surface used by the calendar; rendering and event handlers run unchanged.
class Element {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.className = "";
    this.hidden = false;
    this.scrollTop = 0;
    this.clientWidth = 400;
    this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    this.classList = { add: (value) => { this.className += " " + value; } };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  set textContent(value) { this.children = [String(value)]; }
  get textContent() { return this.children.map((c) => typeof c === "string" ? c : c.textContent).join(""); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  getBoundingClientRect() { return { left: 0, right: 400, bottom: 30, width: 220, height: 160 }; }
  querySelector(tag) { return this.children.find((c) => c.tagName === tag.toUpperCase()); }
  focus() {}
  click() {
    const event = { target: this, currentTarget: this };
    this.onclick?.(event);
    this.listeners.click?.(event);
  }
}

function calendar(storage = new Map(), saveError = null, prefersDark = false) {
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map((m) => [m[1], new Element()]));
  elements.get("menu").hidden = true;
  const messages = [], errors = [], timers = new Map(), documentListeners = {}, windowListeners = {};
  const media = { matches: prefersDark, addEventListener: (_, fn) => { media.onchange = fn; } };
  let onMessage, timerId = 0;
  const context = createContext({
    document: {
      getElementById: (id) => elements.get(id),
      createElement: (tag) => new Element(tag),
      createElementNS: (_, tag) => new Element(tag),
      documentElement: new Element("html"),
      addEventListener: (name, fn) => { documentListeners[name] = fn; },
    },
    window: { chrome: { webview: {
      postMessage: (message) => messages.push(message),
      addEventListener: (_, fn) => { onMessage = fn; },
    } } },
    location: { search: "" },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        if (saveError) throw saveError;
        storage.set(key, value);
      },
    },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    DOMException, URLSearchParams,
    console: { error: (...args) => errors.push(args) },
    matchMedia: () => media,
    getComputedStyle: () => ({ getPropertyValue: () => "64" }),
    addEventListener: (name, fn) => { windowListeners[name] = fn; },
    setInterval() {},
    setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout: (id) => timers.delete(id),
    innerWidth: 430, innerHeight: 700,
  });
  runInContext(source, context, { filename: "app.js" });
  const get = (id) => elements.get(id);
  const choose = (menu, label) => {
    get(menu).click();
    const button = get("menu").children.find((c) => c.textContent === label);
    assert.ok(button, `Expected menu item: ${label}`);
    button.click();
  };
  return {
    get, choose, messages, errors, storage, documentListeners, windowListeners,
    receive: (data) => onMessage({ data }),
    read: (expression) => runInContext(expression, context),
    setDark: (on) => { media.matches = on; media.onchange(); },
    reply: async (events, request = messages.filter((m) => m.type === "load").at(-1)) => {
      onMessage({ data: { type: "data", id: request.id, events, categories: {} } });
      await Promise.resolve();
    },
    fail: async (message, request = messages.filter((m) => m.type === "load").at(-1)) => {
      onMessage({ data: { type: "error", id: request.id, message } });
      await Promise.resolve();
    },
    emit: (data) => onMessage({ data }),
    flushTimers: (delay) => {
      for (const [id, timer] of [...timers]) {
        if (timer.delay === delay) { timers.delete(id); timer.fn(); }
      }
    },
    search: (query) => {
      get("search").value = query;
      get("search").listeners.input({ target: get("search") });
      for (const [id, timer] of timers) {
        if (timer.delay === 150) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

function event(subject, start, end, isAllDay = false) {
  return { id: subject, subject, start, end, isAllDay, showAs: "Busy", response: "Accepted" };
}

const allDay = event("Holiday", "2026-12-04T00:00:00", "2026-12-05T00:00:00", true);
const multiDay = event("Conference", "2026-12-03T00:00:00", "2026-12-07T00:00:00", true);
const timed = event("Team meeting", "2026-12-04T09:00:00", "2026-12-04T10:00:00");
const longTimed = event("Long shift", "2026-12-03T09:00:00", "2026-12-05T11:00:00");
const events = [allDay, multiDay, timed, longTimed];
const countClass = (element, name) => element.children.filter((c) => c.className?.split(" ").includes(name)).length;

test("More options immediately hides and restores all-day events without changing timed events or refetching", async () => {
  const app = calendar();
  await app.reply(events);
  assert.equal(app.get("allDay").textContent, "HolidayConferenceLong shift");
  assert.match(app.get("scroller").textContent, /Team meeting/);
  const upNext = app.get("upNext").textContent;
  assert.match(upNext, /Team meeting/);
  const cachedEvents = app.read("state.events");
  const loads = app.messages.length;
  app.get("scroller").scrollTop = 300;

  app.choose("more", "Show all-day events");
  assert.equal(app.get("allDay").textContent, "Long shift");
  assert.match(app.get("scroller").textContent, /Team meeting/);
  assert.equal(app.get("upNext").textContent, upNext);
  assert.equal(app.get("scroller").scrollTop, 300);
  assert.equal(app.storage.get("showAllDay"), "false");

  const restarted = calendar(app.storage);
  await restarted.reply(events);
  assert.equal(restarted.get("allDay").textContent, "Long shift");
  app.choose("more", "Show all-day events");
  assert.equal(app.get("allDay").textContent, "HolidayConferenceLong shift");
  assert.equal(app.storage.get("showAllDay"), "true");
  assert.equal(app.read("state.events"), cachedEvents);
  assert.equal(app.messages.length, loads);
  const shownAgain = calendar(app.storage);
  await shownAgain.reply(events);
  assert.equal(shownAgain.get("allDay").textContent, "HolidayConferenceLong shift");
});

test("all-day-only calendars update busy dots and Agenda empty state, then restore multi-day events", async () => {
  const app = calendar();
  await app.reply([allDay, multiDay]);
  assert.equal(countClass(app.get("days"), "busy"), 3);
  app.choose("more", "Show all-day events");
  assert.equal(app.get("allDay").children.length, 0);
  assert.equal(countClass(app.get("days"), "busy"), 0);
  app.choose("viewBtn", "Agenda");
  assert.equal(app.get("scroller").textContent, "Nothing scheduled yet");

  app.choose("more", "Show all-day events");
  assert.equal(countClass(app.get("days"), "busy"), 3);
  assert.equal(countClass(app.get("scroller").children[0], "ag-day"), 3);
  assert.match(app.get("scroller").textContent, /Holiday/);
  assert.match(app.get("scroller").textContent, /Conference/);
  app.choose("more", "Show all-day events");
  assert.equal(app.get("scroller").textContent, "Nothing scheduled yet");

  app.choose("more", "Refresh");
  await app.reply(events);
  assert.match(app.get("scroller").textContent, /Team meeting/);
  assert.match(app.get("scroller").textContent, /Long shift/);
  assert.doesNotMatch(app.get("scroller").textContent, /Holiday|Conference/);
  assert.equal(countClass(app.get("days"), "busy"), 3);
});

test("a failed preference save reports the error and leaves visibility unchanged", async () => {
  const app = calendar(new Map(), new DOMException("Storage unavailable", "QuotaExceededError"));
  await app.reply(events);
  app.choose("more", "Show all-day events");
  assert.equal(app.read("state.showAllDay"), true);
  assert.equal(app.get("allDay").textContent, "HolidayConferenceLong shift");
  assert.equal(app.storage.has("showAllDay"), false);
  assert.equal(app.get("toast").hidden, false);
  assert.equal(app.get("toast").textContent, "Couldn't save all-day event visibility.");
  assert.equal(app.errors.length, 1);
});

test("Keep open is remembered and tells the window on startup", () => {
  const app = calendar();
  app.choose("more", "Keep open");
  assert.equal(app.storage.get("keepOpen"), "true");
  assert.equal(app.messages.at(-1).type, "keepOpen");
  assert.equal(app.messages.at(-1).on, true);
  const restarted = calendar(app.storage);
  assert.ok(restarted.messages.some((m) => m.type === "keepOpen" && m.on === true));
});

test("sidebar button and menu follow the host dock state", () => {
  const app = calendar();
  app.get("dock").click();
  assert.equal(app.messages.at(-1).type, "dock");
  assert.equal(app.messages.at(-1).side, "right");
  assert.equal(app.messages.at(-1).autoHide, false);

  app.receive({ type: "dock", side: "left", autoHide: true });
  assert.equal(app.get("dock").attributes["aria-pressed"], "true");
  assert.equal(app.get("dock").attributes["aria-label"], "Undock");
  app.choose("more", "Undock");
  assert.equal(app.messages.at(-1).type, "dock");
  assert.equal(app.messages.at(-1).side, "");
  assert.equal(app.messages.at(-1).autoHide, true);
});

test("Teams is offered only when installed, and a saved Teams choice falls back to the web", () => {
  const app = calendar(new Map([["appointmentOpener", "teams"]]));
  app.get("more").click();
  assert.ok(!app.get("menu").children.some((c) => c.textContent === "Open events in Teams"));
  app.get("more").click();
  app.get("newEvent").click();
  assert.equal(app.messages.at(-1).opener, "web");
  app.read("state.teamsAvailable = true");
  app.choose("more", "Open events in Teams");
  app.get("newEvent").click();
  assert.equal(app.messages.at(-1).opener, "teams");
});

test("search honors toggles while loading and uses the complete cached results when shown again", async () => {
  const app = calendar();
  await app.reply(events);
  app.search("holiday");
  const searchRequest = app.messages.at(-1);
  app.choose("more", "Show all-day events");
  await app.reply(events, searchRequest);
  assert.equal(app.get("scroller").textContent, 'No events match "holiday"');
  const cachedSearch = app.read("state.search.events");
  const loads = app.messages.length;

  app.choose("more", "Show all-day events");
  assert.match(app.get("scroller").textContent, /Holiday/);
  app.choose("more", "Show all-day events");
  assert.equal(app.get("scroller").textContent, 'No events match "holiday"');
  app.search("team");
  assert.match(app.get("scroller").textContent, /Team meeting/);
  app.search("long");
  assert.match(app.get("scroller").textContent, /Long shift/);
  assert.equal(app.read("state.search.events"), cachedSearch);
  assert.equal(app.messages.length, loads);
});

test("slow startup status pill shows only before first load and skips duplicate shown loads", async () => {
  const app = calendar();
  assert.equal(app.messages.filter((m) => m.type === "load").length, 1);

  // Popup shown during cold start should not fire a duplicate load.
  app.emit({ type: "shown" });
  assert.equal(app.messages.filter((m) => m.type === "load").length, 1);

  app.flushTimers(1500);
  const status = app.get("status");
  assert.equal(status.hidden, false);
  assert.equal(status.className, "status");
  assert.equal(countClass(status, "status-spinner"), 1);
  assert.match(status.textContent, /Signing in to Microsoft 365…/);

  // Empty calendar still marks initial load complete so slow refreshes do not re-show sign-in status.
  await app.reply([]);
  assert.equal(status.hidden, true);
  app.choose("more", "Refresh");
  app.flushTimers(1500);
  assert.equal(status.hidden, true);
});

test("load failure shows an error pill with a Try again button that clears stale error on retry", async () => {
  const app = calendar();
  await app.fail("");

  const status = app.get("status");
  assert.equal(status.hidden, false);
  assert.equal(status.className, "status is-error");
  assert.equal(countClass(status, "status-spinner"), 0);
  assert.equal(status.textContent, "Couldn't load your calendar. Try again");
  const retry = status.querySelector("button");
  assert.ok(retry, "Expected Try again button");
  assert.equal(retry.attributes.type, "button");
  assert.equal(retry.textContent, "Try again");

  const beforeRetry = app.messages.length;
  retry.click();
  assert.equal(app.messages.length, beforeRetry + 1);
  assert.equal(status.hidden, true);
  assert.equal(status.className, "status");

  // Reopening after a settled failed load retries once state.loading is cleared.
  await app.fail("HTTP 503");
  const beforeShown = app.messages.length;
  app.emit({ type: "shown" });
  assert.equal(app.messages.length, beforeShown + 1);
  assert.equal(status.hidden, true);

  await app.reply(events);
  assert.equal(status.hidden, true);
});


test("dragging the header asks the host to move the window even before Keep open is on", () => {
  const app = calendar();
  const down = app.get("top").listeners.mousedown;
  const before = app.messages.length;
  down({ button: 2, target: { closest: () => null } });
  down({ button: 0, target: { closest: () => ({}) } });
  assert.equal(app.messages.length, before);
  down({ button: 0, target: { closest: () => null } });
  assert.equal(app.messages.at(-1).type, "drag");
});

test("a completed native drag checks Keep open without repeating the host request", () => {
  const app = calendar();
  const before = app.messages.length;
  app.receive({ type: "keepOpenChanged", on: true });
  assert.equal(app.storage.get("keepOpen"), "true");
  assert.equal(app.messages.length, before);
  app.get("more").click();
  const item = app.get("menu").children.find((c) => c.textContent === "Keep open");
  assert.equal(item.attributes["aria-checked"], "true");
});

test("menus close when the title bar is pressed, the window loses focus, or the button is clicked again", () => {
  const app = calendar();
  const menu = app.get("menu");
  menu.contains = (target) => target === menu;
  app.get("more").click();
  app.documentListeners.mousedown({ target: { closest: () => null } });
  assert.equal(menu.hidden, true);
  app.get("viewBtn").click();
  app.windowListeners.blur();
  assert.equal(menu.hidden, true);
  app.get("more").click();
  app.get("more").click();
  assert.equal(menu.hidden, true);
});

const invite = { ...timed, organizerEmail: "organizer@example.com",
  webLink: "https://outlook.office.com/calendar/applink/item/invite%2Fid" };
function inviteMenu(app, ev = invite) {
  app.read(`eventMenu({ preventDefault() {}, clientX: 10, clientY: 20 }, ${JSON.stringify(ev)})`);
  return app.get("menu").children.find((c) => c.attributes.role === "group");
}

test("invite responses form one separated group, absent for organizers, appointments and cancellations", () => {
  const app = calendar();
  const group = inviteMenu(app);
  assert.equal(group.attributes["aria-label"], "Respond to invite");
  assert.deepEqual(group.children.map((c) => c.textContent), ["Accept", "Decline", "Tentatively accept", "Follow"]);
  const children = app.get("menu").children;
  assert.equal(children.at(-2).tagName, "HR");
  assert.equal(children.at(-1), group);
  for (const extra of [{ isOrganizer: true }, { isCancelled: true }, { organizerEmail: null }]) {
    assert.equal(inviteMenu(app, { ...invite, ...extra }), undefined);
  }
  assert.equal(inviteMenu(app, { ...invite, isAllDay: true }).children.length, 4);
});

for (const [label, response, status, showAs] of [
  ["Accept", "accept", "Accepted", "Busy"],
  ["Decline", "decline", "Declined", "Free"],
  ["Tentatively accept", "tentativelyAccept", "TentativelyAccepted", "Tentative"],
]) {
  test(`${label} immediately updates only the affected invite after confirmation`, async () => {
    const app = calendar();
    const initial = { ...invite,
      response: response === "tentativelyAccept" ? "Accepted" : "NotResponded",
      showAs: response === "tentativelyAccept" ? "Busy" : "Tentative" };
    await app.reply([initial, longTimed]);
    const unrelated = app.read("state.events[1]");
    app.get("scroller").scrollTop = 300;
    inviteMenu(app, initial).children.find((c) => c.textContent === label).click();
    const request = app.messages.at(-1);
    assert.equal(request.type, "respondToEvent");
    assert.equal(request.eventId, invite.id);
    assert.equal(request.response, response);
    assert.equal(app.get("menu").hidden, true);
    assert.equal(app.messages.filter((m) => m.type === "load").length, 1);
    assert.equal(app.read("state.events[0].response"), initial.response);
    const group = inviteMenu(app);
    assert.ok(group.children.every((c) => c.attributes.disabled === true));
    group.children[0].click();
    assert.equal(app.messages.at(-1), request);

    app.receive({ type: "eventResponse", id: request.id });
    await Promise.resolve();
    assert.equal(app.get("toast").textContent, "Response sent.");
    assert.equal(app.messages.at(-1), request);
    assert.equal(app.read("state.events[0].response"), status);
    assert.equal(app.read("state.events[0].showAs"), showAs);
    assert.equal(app.read("state.events[1]"), unrelated);
    assert.equal(app.get("scroller").scrollTop, 300);
    const card = app.get("scroller").children[0].children.find((c) => c.textContent.includes(invite.subject));
    const classes = card.className.split(" ");
    assert.equal(classes.includes("tentative"), response === "tentativelyAccept");
    assert.equal(classes.includes("declined"), response === "decline");
    assert.equal(classes.includes("free"), response === "decline");
    assert.ok(inviteMenu(app).children.every((c) => !c.attributes.disabled));
  });
}

test("response errors preserve the invite, show the error, and allow retry", async () => {
  const app = calendar();
  await app.reply([invite]);
  inviteMenu(app).children[0].click();
  const request = app.messages.at(-1);
  app.receive({ type: "error", id: request.id, message: "HTTP 403" });
  await Promise.resolve();
  assert.equal(app.get("toast").textContent, "Couldn't respond to the invite: HTTP 403");
  assert.equal(app.errors.length, 1);
  assert.equal(app.messages.at(-1), request);
  assert.equal(app.read("state.events[0].id"), invite.id);
  assert.equal(app.read("state.events[0].response"), invite.response);
  assert.equal(app.read("state.events[0].showAs"), invite.showAs);
  inviteMenu(app).children[0].click();
  assert.equal(app.messages.at(-1).type, "respondToEvent");
  assert.notEqual(app.messages.at(-1).id, request.id);
});

test("confirmed responses update search and agenda caches without clearing the query or reloading", async () => {
  const app = calendar();
  await app.reply([invite]);
  app.search("team");
  await app.reply([invite]);
  const search = app.read("state.search");
  const loads = app.messages.filter((m) => m.type === "load").length;
  app.get("scroller").scrollTop = 120;
  inviteMenu(app).children[1].click();
  app.receive({ type: "eventResponse", id: app.messages.at(-1).id });
  await Promise.resolve();

  assert.equal(app.read("state.search"), search);
  assert.equal(app.read("state.query"), "team");
  assert.equal(app.read("state.search.events[0].response"), "Declined");
  assert.equal(app.read("state.events[0].response"), "Declined");
  assert.equal(app.messages.filter((m) => m.type === "load").length, loads);
  assert.equal(app.get("scroller").scrollTop, 120);
  const searchCard = app.get("scroller").children[0].children.find((c) => c.className.includes("ag-item"));
  assert.ok(searchCard.className.includes("declined"));
  assert.equal(app.get("upNext").hidden, true);

  app.search("");
  app.choose("viewBtn", "Agenda");
  const agendaCard = app.get("scroller").children[0].children.find((c) => c.className.includes("ag-item"));
  assert.ok(agendaCard.className.includes("declined"));
});

test("all-day invite styling updates immediately after a tentative response", async () => {
  const app = calendar();
  const initial = { ...invite, ...allDay, organizerEmail: invite.organizerEmail };
  await app.reply([initial]);
  inviteMenu(app, initial).children[2].click();
  app.receive({ type: "eventResponse", id: app.messages.at(-1).id });
  await Promise.resolve();
  assert.ok(app.get("allDay").children[0].className.includes("tentative"));
  assert.equal(app.read("state.events[0].response"), "TentativelyAccepted");
});

for (const view of ["calendar", "search"]) {
  test(`an older in-flight ${view} read cannot undo a confirmed invite response`, async () => {
    const app = calendar();
    await app.reply([invite]);
    inviteMenu(app).children[2].click();
    const responseRequest = app.messages.at(-1);
    if (view === "calendar") app.choose("more", "Refresh");
    else app.search("team");
    const loadRequest = app.messages.at(-1);
    assert.equal(loadRequest.type, "load");

    app.receive({ type: "eventResponse", id: responseRequest.id });
    await Promise.resolve();
    await app.reply([invite], loadRequest);

    assert.equal(app.read("state.events[0].response"), "TentativelyAccepted");
    if (view === "search") assert.equal(app.read("state.search.events[0].response"), "TentativelyAccepted");
    const card = app.get("scroller").children[0].children.find((c) => c.textContent.includes(invite.subject));
    assert.ok(card.className.includes("tentative"));
  });
}

test("Follow opens the web invite regardless of opener, and never sends an RSVP", () => {
  const app = calendar(new Map([["appointmentOpener", "classic"]]));
  inviteMenu(app).children[3].click();
  assert.equal(app.messages.at(-1).type, "open");
  assert.equal(app.messages.at(-1).url, "https://outlook.office.com/calendar/item/invite%2Fid");
  assert.equal(app.get("toast").textContent, "Choose Follow in Outlook on the web.");
  assert.ok(!app.messages.some((m) => m.type === "respondToEvent"));
  assert.equal(inviteMenu(app, { ...invite, webLink: null }).children[3].attributes.disabled, true);
});

function contrast(first, second) {
  const luminance = (hex) => {
    const rgb = hex.slice(1).match(/../g).map((part) => {
      const value = parseInt(part, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  };
  const values = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

test("all Outlook category presets keep readable text on solid and tentative fills in both themes", () => {
  const app = calendar();
  for (const isDark of [false, true]) {
    app.setDark(isDark);
    for (let preset = 0; preset < 25; preset++) {
      const colors = app.read(`state.categories = { Work: "Preset${preset}" }; colorVars({ category: "Work" })`);
      for (const foreground of ["--ink", "--ink-2"]) {
        for (const background of ["--fill", "--fill-2"]) {
          const ratio = contrast(colors[foreground], colors[background]);
          assert.ok(ratio >= 4.5, `Preset${preset}, dark=${isDark}: ${foreground}/${background} is ${ratio.toFixed(2)}:1`);
        }
      }
    }
  }
});

test("missing and unknown categories use Outlook blue without changing category assignments", () => {
  const app = calendar();
  for (const isDark of [false, true]) {
    app.setDark(isDark);
    app.read('state.categories = { Blue: "Preset7", None: "None", Unknown: "Preset99", Invalid: "Other", Lowercase: "preset7" }');
    const blue = JSON.stringify(app.read('colorVars({ category: "Blue" })'));
    for (const category of [null, "Missing", "None", "Unknown", "Invalid", "Lowercase"]) {
      assert.equal(JSON.stringify(app.read(`colorVars({ category: ${JSON.stringify(category)} })`)), blue);
    }
    assert.equal(app.read("state.categories.Unknown"), "Preset99");
  }
});

test("switching system theme recolors timed and all-day events in place without reloading", async () => {
  const app = calendar();
  await app.reply([{ ...timed, category: "Work" }, { ...allDay, category: "Work" }]);
  app.read('state.categories = { Work: "Preset2" }; render()');
  const timedCard = () => app.get("scroller").children[0].children.find((c) => c.className.split(" ").includes("event"));
  const lightFill = timedCard().style["--fill"];
  const cachedEvents = app.read("state.events");
  const count = app.messages.length;
  app.setDark(true);
  assert.notEqual(timedCard().style["--fill"], lightFill);
  assert.equal(app.get("allDay").children[0].style["--fill"], timedCard().style["--fill"]);
  assert.equal(app.get("allDay").children[0].style["--ink"], "#ffffff");
  app.setDark(false);
  assert.equal(timedCard().style["--fill"], lightFill);
  assert.equal(app.get("allDay").children[0].style["--fill"], lightFill);
  assert.equal(app.read("state.events"), cachedEvents);
  assert.equal(app.messages.length, count);
});
