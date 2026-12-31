import { attempt, chooseFiles, commandName, connect, describeWith, expectFiles, live, menuView, onlyRunning, run, taskList, threadList, watch } from "./live.js";
import { OPTIONS, TOOLS, buildCommand } from "./options.js";
import { ApiError, confirmButton, duration, get, h, icon, post, size, toast, upload } from "./ui.js";

const app = document.getElementById("app");
let bot = { commands: [], features: {} };
let leavePage = () => {};

const firstWord = (text) => text.split(/\s/)[0];
/** Which command of the bot a typed name or alias belongs to. */
const commandOf = (text) => {
  const name = firstWord(text);
  return bot.commands.find((c) => c.name === name || c.command === name || c.aliases.includes(name))?.name || name;
};
const DOWNLOADS = new Set(TOOLS.flatMap((t) => [t.cloud, t.telegram]).filter(Boolean));
const SEARCHES = ["list", "search", "nzbsearch", "count", "del"];
const PEOPLE = ["users", "auth", "unauth", "addsudo", "rmsudo"];
const QUICK = ["stats", "ping", "log", "restart"];
const CODE = ["shell", "exec", "aexec", "clearlocals"];

/** The words shown for a command: what it is about, and what is done with it. */
function describe(text, about) {
  const name = commandOf(text);
  const rest = text.slice(firstWord(text).length).trim();
  const named = bot.commands.find((c) => c.name === name);
  const place = ["cloud", "telegram"].find((p) => TOOLS.some((t) => t[p] === name));
  if (!place) return { what: named?.title || NAMES[name] || `/${name}`, where: about || rest };
  const tool = TOOLS.find((t) => t[place] === name);
  const newName = rest.match(/(?:^|\s)-n\s+(.+?)(?=\s-[a-z]+(?:\s|$)|$)/)?.[1];
  const link = rest.startsWith("-") ? "" : firstWord(rest);
  return {
    what: newName || about || linkName(link) || tool.name,
    where: [tool.id === "clone" ? "copy" : place === "telegram" ? "to Telegram" : "to cloud", ["auto", "clone"].includes(tool.id) ? "" : `with ${tool.name.split(" (")[0]}`].filter(Boolean).join(" "),
  };
}

const NAMES = {
  list: "Drive search",
  search: "Torrent search",
  nzbsearch: "Usenet search",
  count: "Count",
  del: "Delete from Drive",
  stats: "Statistics",
  ping: "Ping",
  log: "Log",
  restart: "Restart",
  shell: "Shell",
  exec: "Python",
  aexec: "Async Python",
  clearlocals: "Forget Python variables",
  users: "Everyone's settings",
  auth: "Allow",
  unauth: "No longer allow",
  addsudo: "Make admin",
  rmsudo: "Take admin away",
  cancelall: "Cancel several",
};

function linkName(link) {
  try {
    const url = new URL(link);
    if (url.protocol === "magnet:") return url.searchParams.get("dn") || "Magnet link";
    const last = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || "");
    return /\.\w{2,5}$/.test(last) ? last : `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return link;
  }
}

const header = (title, ...right) => h("header", {}, h("h1", {}, title), right);
const section = (title, right, ...nodes) => h("section", { class: "section" }, h("div", { class: "section-head" }, h("h2", {}, title), right), nodes);

function segments(choices, value, onChange, label) {
  const node = h("div", { class: "segments", role: "group", "aria-label": label });
  const select = (id) => {
    for (const b of node.children) b.setAttribute("aria-pressed", String(b.dataset.id === id));
  };
  for (const { id, name, sign } of choices) {
    node.append(
      h("button", { type: "button", "data-id": id, onclick: () => (select(id), onChange(id)) }, sign && icon(sign), name),
    );
  }
  select(value);
  return node;
}

const remember = (key, value) => (value === undefined ? localStorage.getItem(key) : localStorage.setItem(key, value));

// -------------------------------------------------------------- downloads

function downloadsPage() {
  let place = remember("place") === "telegram" ? "telegram" : "cloud";
  let tool = "auto";
  let tab = "";
  let files = [];
  const chosen = new Map(); // "-n:cloud" -> {on, text}

  const links = h("textarea", { rows: 2, "aria-label": "Links", placeholder: "Paste links or magnets, one per line", spellcheck: "false" });
  const picker = h("input", { type: "file", multiple: true, hidden: true });
  const chips = h("div", { class: "chips" });
  const toolSelect = h("select", { class: "pick", "aria-label": "Download with" });
  const note = h("p", { class: "hint warn" });
  const tabs = h("div", { class: "option-tabs", role: "tablist", "aria-label": "Options" });
  const body = h("div", { class: "option-body", role: "tabpanel" });
  const command = h("div", { class: "preview", title: "The command that is sent to the bot" });
  const options = h("div", { hidden: true }, h("div", { class: "options" }, tabs, body), command);
  const badge = h("span", { class: "badge", hidden: true });
  const more = h("button", { type: "button", class: "btn quiet", "aria-expanded": "false" }, icon("tune"), "Options", badge);
  const start = h("button", { type: "submit", class: "btn main" }, "Start");

  const current = () => TOOLS.find((t) => t.id === tool);
  const available = (item) => item.for.includes(tool) && (!item.on || item.on === place);
  const key = (item) => `${item.flag}:${item.on || ""}`;
  const locked = (item) => item.needs && !bot.features[item.needs];
  const groups = () =>
    OPTIONS.filter((g) => !g.on || g.on === place)
      .map((g) => ({ title: g.title, items: g.items.filter(available) }))
      .filter((g) => g.items.length);
  const isOn = (item) => {
    const state = chosen.get(key(item));
    return Boolean(state && !locked(item) && (item.kind === "text" ? state.text.trim() : state.on));
  };
  const active = () => groups().flatMap((g) => g.items).filter(isOn);
  const extra = () => chosen.get("extra")?.text || "";
  const values = () => active().map((item) => ({ flag: item.flag, value: item.kind === "tick" ? true : chosen.get(key(item)).text }));
  const lines = () => links.value.split("\n").map((l) => l.trim()).filter(Boolean);
  const make = (rest) => buildCommand(current()[place], { values: values(), extra: extra(), ...rest });
  // with a folder name, several files become one task
  const together = () => files.length > 1 && values().some((v) => v.flag === "-m");

  function chip(text, title, remove) {
    return h("span", { class: "chip-on", title }, h("span", { class: "clip" }, text), h("button", { type: "button", "aria-label": `Remove ${text}`, onclick: remove }, icon("close")));
  }

  function refresh() {
    const list = lines();
    const on = active();
    const count = on.length + (extra().trim() ? 1 : 0);
    badge.textContent = count;
    badge.hidden = !count;
    command.textContent = `/${make(list.length > 1 ? { bulk: true } : list.length ? { link: list[0] } : together() ? { several: files.length } : { link: files.length ? "" : "link" })}`;
    for (const b of tabs.children) {
      const group = groups().find((g) => g.title === b.dataset.id);
      b.classList.toggle("has", group ? group.items.some(isOn) : Boolean(extra().trim()));
    }
    chips.replaceChildren(
      ...files.map((file) =>
        chip(`${file.name}, ${size(file.size)}`, file.name, () => {
          files = files.filter((f) => f !== file);
          refresh();
        }),
      ),
      ...on.map((item) => {
        const state = chosen.get(key(item));
        const text = item.kind !== "tick" && state.text.trim();
        return chip(text ? `${item.name}: ${/password/i.test(item.name + item.place) ? "set" : text}` : item.name, item.hint || "", () => {
          chosen.delete(key(item));
          draw();
        });
      }),
    );
    chips.hidden = !chips.children.length;
  }

  function option(item) {
    const state = chosen.get(key(item)) || { on: false, text: "" };
    chosen.set(key(item), state);
    const text = h("input", { class: "field", value: state.text, placeholder: item.place || "", oninput: (e) => ((state.text = e.target.value), refresh()) });
    if (item.kind === "text")
      return h("label", { class: "named" }, h("span", {}, item.name), text, item.hint && h("span", { class: "hint" }, item.hint));
    const off = locked(item);
    const id = `option${key(item)}`.replace(/\W/g, "");
    const tick = h("input", { type: "checkbox", id, checked: state.on && !off, disabled: Boolean(off) });
    if (item.kind === "both") text.setAttribute("aria-label", `${item.name}: ${item.place}`);
    text.hidden = item.kind !== "both" || !state.on;
    tick.addEventListener("change", () => {
      state.on = tick.checked;
      text.hidden = item.kind !== "both" || !state.on;
      if (!text.hidden) text.focus();
      refresh();
    });
    const turnOn = off && h("span", { class: "hint" }, item.missing, h("button", { type: "button", class: "btn slim", onclick: (e) => attempt(allowChoosing, e.currentTarget) }, "Turn on"));
    return h("div", { class: "tick" }, tick, h("div", {}, h("label", { for: id }, item.name), off ? turnOn : item.hint && h("span", { class: "hint" }, item.hint), item.kind === "both" && text));
  }

  /** The bot only lets files be chosen when it knows an address for it. */
  async function allowChoosing() {
    await post("/api/variables", { name: "BASE_URL", value: location.origin });
    bot = await get("/api/commands");
    chosen.set("-s:", { on: true, text: "" });
    draw();
    toast("Turned on. BASE_URL is now the address of this page.");
  }

  function draw() {
    const tools = TOOLS.filter((t) => t[place]);
    if (!tools.some((t) => t.id === tool)) tool = "auto";
    toolSelect.replaceChildren(...tools.map((t) => h("option", { value: t.id, selected: t.id === tool }, t.name)));
    const { needs, missing } = current();
    note.textContent = needs && !bot.features[needs] ? missing : "";
    note.hidden = !note.textContent;
    const list = groups();
    if (tab !== "Anything else" && !list.some((g) => g.title === tab)) tab = list[0].title;
    tabs.replaceChildren(
      ...[...list.map((g) => g.title), "Anything else"].map((title) =>
        h("button", { type: "button", role: "tab", "data-id": title, "aria-selected": String(title === tab), onclick: () => ((tab = title), draw()) }, title),
      ),
    );
    const group = list.find((g) => g.title === tab);
    if (group) body.replaceChildren(...group.items.map(option));
    else {
      const state = chosen.get("extra") || { text: "" };
      chosen.set("extra", state);
      body.replaceChildren(
        h(
          "label",
          { class: "named wide" },
          h("span", {}, "Added to the command as it is"),
          h("input", { class: "field code", value: state.text, placeholder: "-flag value", spellcheck: "false", oninput: (e) => ((state.text = e.target.value), refresh()) }),
          h("span", { class: "hint" }, "For an option of the bot that isn't listed here."),
        ),
      );
    }
    refresh();
  }

  const addFiles = (list) => {
    files = [...files, ...list];
    refresh();
  };

  async function submit() {
    const list = lines();
    if (!list.length && !files.length) {
      links.focus();
      throw new ApiError("Paste a link or add a file first.", 400);
    }
    if (values().some((v) => v.flag === "-s") && tool !== "yt") expectFiles();
    const send = (file, i, all) =>
      upload(file, (part) => (start.textContent = `${all > 1 ? `${i + 1} of ${all}: ` : ""}${Math.round(part * 100)}%`));
    if (together()) {
      const group = [...files];
      const uploads = [];
      for (const [i, file] of group.entries()) uploads.push((await send(file, i, group.length)).id);
      await run(make({ several: group.length }), { uploads });
      files = files.filter((f) => !group.includes(f));
      refresh();
    } else {
      // a file that was started is taken off the list, so a retry sends the rest
      for (const [i, file] of [...files].entries()) {
        const { id } = await send(file, i, files.length + i);
        await run(make({}), { uploads: [id] });
        files = files.filter((f) => f !== file);
        refresh();
      }
    }
    if (list.length === 1) await run(make({ link: list[0] }));
    else if (list.length) await run(make({ bulk: true }), { reply: list.join("\n") });
    links.value = "";
    // a name fits one download, the other options stay for the next one
    chosen.delete("-n:");
    draw();
    toast("Started");
  }

  const form = h(
    "form",
    { class: "panel composer" },
    links,
    chips,
    h(
      "div",
      { class: "toolbar" },
      segments(
        [
          { id: "cloud", name: "Cloud", sign: "cloud" },
          { id: "telegram", name: "Telegram", sign: "send" },
        ],
        place,
        (id) => {
          place = id;
          remember("place", id);
          draw();
        },
        "Where the files go",
      ),
      toolSelect,
      h("button", { type: "button", class: "btn quiet", onclick: () => picker.click() }, icon("plus"), "File"),
      more,
      start,
      picker,
    ),
    note,
    options,
  );
  more.addEventListener("click", () => {
    options.hidden = !options.hidden;
    more.setAttribute("aria-expanded", String(!options.hidden));
  });
  toolSelect.addEventListener("change", () => ((tool = toolSelect.value), draw()));
  links.addEventListener("input", refresh);
  links.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) form.requestSubmit();
  });
  picker.addEventListener("change", () => (addFiles(picker.files), (picker.value = "")));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (start.disabled) return;
    await attempt(submit, start);
    start.textContent = "Start";
  });
  draw();

  const tasks = taskList();
  const cancelAll = h("button", { type: "button", class: "btn quiet slim", onclick: (e) => attempt(() => run("cancelall"), e.currentTarget) }, "Cancel several");
  const recent = threadList((text, root) => (DOWNLOADS.has(commandOf(text)) && !onlyRunning(root)) || ["cancelall", ""].includes(commandOf(text)), "Finished downloads and their links show up here.");
  const running = section("Running", cancelAll, tasks.node);
  const sync = () => {
    tasks.sync();
    recent.sync();
    running.hidden = !live.tasks.length;
  };

  // files can be dropped anywhere on the page
  const drag = (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    document.body.classList.toggle("drop-on", event.type === "dragover");
    if (event.type === "drop") addFiles(event.dataTransfer.files);
  };
  const kinds = ["dragover", "dragleave", "drop"];
  for (const kind of kinds) document.addEventListener(kind, drag);
  return {
    page: [header("Downloads"), form, running, section("Results", recent.clear, recent.node)],
    sync,
    leave: () => kinds.forEach((kind) => document.removeEventListener(kind, drag)),
  };
}

// ------------------------------------------------------- one-line commands

function oneLiner({ label, place, action, command, danger }) {
  const input = h("input", { class: "field", placeholder: place, "aria-label": label });
  const go = async (button) => {
    if (!input.value.trim()) return input.focus();
    const id = await attempt(() => run(`${command()} ${input.value.trim()}`), button);
    return id && (input.value = "");
  };
  const button = danger ? confirmButton(action, `${action}?`, go, "btn danger") : h("button", { type: "submit", class: "btn" }, action);
  const form = h("form", {}, h("div", { class: "named" }, h("span", {}, label)), h("div", { class: "row" }, h("div", { class: "grow" }, input), button));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (danger) button.click();
    else go(button);
  });
  return form;
}

function searchPage() {
  let where = "list";
  const hint = h("p", { class: "hint warn" });
  const query = h("input", { class: "field", type: "search", placeholder: "What are you looking for?", "aria-label": "Search" });
  const button = h("button", { type: "submit", class: "btn main" }, "Search");
  const draw = () => {
    hint.textContent =
      where === "search" && !bot.features.search
        ? "Torrent search needs SEARCH_API_LINK or SEARCH_PLUGINS in Bot settings."
        : where === "nzbsearch" && !bot.features.nzbsearch
          ? "Usenet search needs HYDRA_IP and HYDRA_API_KEY in Bot settings."
          : "";
    hint.hidden = !hint.textContent;
  };
  const form = h(
    "form",
    { class: "panel pad" },
    segments(
      [
        { id: "list", name: "Google Drive" },
        { id: "search", name: "Torrents" },
        { id: "nzbsearch", name: "Usenet" },
      ],
      where,
      (id) => ((where = id), draw()),
      "Where to search",
    ),
    h("div", { class: "row" }, h("div", { class: "grow" }, query), button),
    hint,
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // torrent search without words offers the trending ones
    if (query.value.trim() || where === "search") attempt(() => run(`${where} ${query.value}`), button);
    else query.focus();
  });
  draw();
  const results = threadList((text) => SEARCHES.includes(commandOf(text)), "Results show up here.");
  return {
    page: [
      header("Search"),
      form,
      section("Results", results.clear, results.node),
      section("Google Drive links", null, h(
        "div",
        { class: "panel pad" },
        oneLiner({ label: "Count files and size", place: "Drive link", action: "Count", command: () => "count" }),
        oneLiner({ label: "Delete from Drive", place: "Drive link", action: "Delete", command: () => "del", danger: true }),
        h("p", { class: "hint" }, "To copy a Drive or rclone folder, use Downloads and pick “Copy inside the cloud”."),
      )),
    ],
    sync: results.sync,
  };
}

function rssPage() {
  const menu = menuView("rss", "Open RSS menu");
  const others = threadList((text, root) => commandOf(text) === "rss" && root !== newest(), "");
  const newest = () => Math.max(0, ...[...live.messages.values()].filter((m) => m.mine && m.html === "/rss").map((m) => m.id));
  if (!menu.sync()) menu.start();
  return {
    page: [header("RSS"), !bot.features.database && h("p", { class: "hint warn" }, "Without DATABASE_URL in the bot's settings, feeds are lost when it restarts."), menu.node, others.node].filter(Boolean),
    sync: () => {
      menu.sync();
      others.sync();
    },
  };
}

const FIXED = "Set in config.py";

/** All variables of the bot, each changed in its own row. */
function variablesView() {
  const filter = h("input", { class: "field", type: "search", placeholder: "Find a setting", "aria-label": "Find a setting" });
  const box = h("div", { class: "stack" });
  const none = h("p", { class: "empty", hidden: true }, "No setting has that in its name.");
  let rows = [];

  const save = (item, value, button) =>
    attempt(async () => {
      const { groups } = await post("/api/variables", { name: item.name, value });
      const fresh = groups.flatMap((g) => g.items).find((i) => i.name === item.name);
      Object.assign(item, fresh);
      bot = await get("/api/commands");
      toast(`${item.name} saved`);
      return true;
    }, button);

  function row(item) {
    const node = h("div", { class: "variable" });
    const close = (form) => (form.remove(), draw());
    const edit = () => {
      if (node.querySelector("form")) return close(node.querySelector("form"));
      const long = ["list", "dict"].includes(item.kind) || (item.value || "").length > 60;
      const input = h(long ? "textarea" : "input", { class: "field code", "aria-label": item.name, spellcheck: "false", autocomplete: "off", placeholder: item.secret && item.set ? "Type a new value to replace the saved one" : "", rows: long ? 4 : undefined });
      if (item.kind === "int") input.inputMode = "numeric";
      if (item.value !== null) input.value = item.value;
      const go = h("button", { type: "submit", class: "btn main slim" }, "Save");
      const form = h(
        "form",
        {},
        input,
        h(
          "div",
          { class: "row" },
          go,
          h("button", { type: "button", class: "btn quiet slim", onclick: () => close(form) }, "Cancel"),
          item.set && h("button", { type: "button", class: "btn quiet slim", onclick: async (e) => (await save(item, "", e.currentTarget)) && close(form) }, "Back to default"),
        ),
      );
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!input.value.trim()) return input.focus();
        if (await save(item, input.value.trim(), go)) close(form);
      });
      node.append(form);
      input.focus();
    };
    const draw = () => {
      const value = h("div", { class: "value" });
      if (item.kind === "bool") {
        const toggle = h("input", { type: "checkbox", class: "switch", role: "switch", "aria-label": item.name, checked: Boolean(item.value) });
        toggle.addEventListener("change", async () => {
          await save(item, String(toggle.checked), toggle);
          toggle.checked = Boolean(item.value);
        });
        value.append(toggle);
      } else {
        const text = item.secret ? (item.set ? "Saved, hidden" : "") : String(item.value ?? "");
        value.append(h("span", { class: "clip", title: item.secret ? "" : text }, item.fixed ? (item.set ? FIXED : "Not set") : text || "Not set"));
        if (!item.fixed) value.append(h("button", { type: "button", class: "btn quiet slim", "aria-label": `Change ${item.name}`, onclick: edit }, "Change"));
      }
      node.replaceChildren(h("div", { class: "name" }, item.name), value);
    };
    draw();
    return node;
  }

  const search = () => {
    const word = filter.value.trim().toUpperCase().replace(/\s+/g, "_");
    for (const { node, items } of rows) {
      for (const item of items) item.node.hidden = !item.name.includes(word);
      node.hidden = items.every((item) => item.node.hidden);
    }
    none.hidden = rows.some(({ node }) => !node.hidden);
  };
  filter.addEventListener("input", search);
  const load = () =>
    attempt(async () => {
      const { groups } = await get("/api/variables");
      rows = groups.map(({ title, items }) => {
        const list = items.map((item) => ({ name: item.name, node: row(item) }));
        return { items: list, node: h("section", { class: "group" }, h("h3", {}, title), h("div", { class: "panel list" }, list.map((i) => i.node))) };
      });
      box.replaceChildren(...rows.map((r) => r.node));
      search();
    });
  return { node: h("div", { class: "stack" }, filter, none, box), load };
}

function settingsPage() {
  let which = "usetting";
  const mine = menuView("usetting", "Open my settings");
  const tools = menuView("bsetting", "Open the bot's menu");
  const variables = variablesView();
  const people = threadList((text) => PEOPLE.includes(commandOf(text)), "");
  const about = h("p", { class: "soft" });
  const box = h("div", { class: "stack" });
  const peoplePanel = h(
    "div",
    { class: "stack" },
    h(
      "div",
      { class: "panel pad" },
      oneLiner({ label: "Allow a person or group", place: "Telegram id", action: "Allow", command: () => "auth" }),
      oneLiner({ label: "No longer allow", place: "Telegram id", action: "Remove", command: () => "unauth" }),
      oneLiner({ label: "Make someone an admin (sudo)", place: "Telegram id", action: "Make admin", command: () => "addsudo" }),
      oneLiner({ label: "Take admin away", place: "Telegram id", action: "Take away", command: () => "rmsudo" }),
      h("div", {}, h("button", { type: "button", class: "btn", onclick: (e) => attempt(() => run("users"), e.currentTarget) }, "Show everyone's settings")),
    ),
    people.node,
  );
  const views = {
    usetting: { node: mine.node, open: () => mine.sync() || mine.start(), about: "Your own defaults: destination, how Telegram files look, tokens, FFmpeg and more." },
    bsetting: { node: variables.node, open: variables.load, about: "Settings for the whole bot." },
    tools: { node: tools.node, open: () => tools.sync() || tools.start(), about: "Settings of aria2, qBittorrent and SABnzbd, and private files like token.pickle or rclone.conf." },
    people: { node: peoplePanel, about: "Who may use the bot on Telegram." },
  };
  const draw = () => {
    box.replaceChildren(views[which].node);
    about.textContent = views[which].about;
    views[which].open?.();
  };
  const tabs = segments(
    [
      { id: "usetting", name: "Mine" },
      { id: "bsetting", name: "Bot" },
      { id: "tools", name: "Tools" },
      { id: "people", name: "People" },
    ],
    which,
    (id) => ((which = id), draw()),
    "Settings",
  );
  draw();
  return {
    page: [
      header("Settings", tabs),
      about,
      !bot.features.database && h("p", { class: "hint warn" }, "The bot has no DATABASE_URL, so changes made here are lost when it restarts."),
      box,
    ].filter(Boolean),
    sync: () => {
      mine.sync();
      tools.sync();
      people.sync();
    },
  };
}

function systemPage() {
  let kind = "shell";
  const code = h("textarea", { class: "field code", rows: 4, spellcheck: "false", "aria-label": "Command", placeholder: "df -h" });
  const go = h("button", { type: "submit", class: "btn main" }, "Run");
  const form = h(
    "form",
    { class: "panel pad" },
    segments(
      [
        { id: "shell", name: "Shell" },
        { id: "exec", name: "Python" },
        { id: "aexec", name: "Async Python" },
      ],
      kind,
      (id) => {
        kind = id;
        code.placeholder = { shell: "df -h", exec: "return 1 + 1", aexec: "return await bot.get_me()" }[id];
      },
      "Language",
    ),
    code,
    h("div", { class: "row" }, go, h("button", { type: "button", class: "btn quiet", onclick: (e) => attempt(() => run("clearlocals"), e.currentTarget) }, "Forget Python variables")),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (code.value.trim()) attempt(() => run(`${kind} ${code.value}`), go);
    else code.focus();
  });
  const stat = (name) => {
    const value = h("b", { class: "num" }, "–");
    const more = h("span", { class: "num" });
    const fill = h("i");
    const node = h("div", { class: "stat" }, h("span", {}, name), value, more, h("div", { class: "bar" }, fill));
    const set = (percent, text) => {
      value.textContent = `${Math.round(percent)}%`;
      more.textContent = text;
      fill.style.width = `${percent}%`;
      node.classList.toggle("high", percent > 90);
    };
    return { node, set, value, more, bar: fill.parentNode };
  };
  const [cpu, ram, disk, net] = ["Processor", "Memory", "Disk", "Network"].map(stat);
  net.bar.remove();
  const machine = () => {
    const m = live.machine;
    if (!m) return;
    cpu.set(m.cpu, `Up ${duration(m.uptime)}`);
    ram.set(m.ram, "in use");
    disk.set(m.disk, `${size(m.free)} free`);
    net.value.textContent = `${size(m.down)}/s`;
    net.more.textContent = `${size(m.up)}/s sent`;
  };
  const stopMachine = watch(machine);
  machine();
  const button = (label, command) => h("button", { type: "button", class: "btn", onclick: (e) => attempt(() => run(command), e.currentTarget) }, label);
  // each answer stands right below what asked for it, of the buttons only the last
  const last = () => Math.max(0, ...[...live.messages.values()].filter((m) => m.mine && QUICK.includes(commandOf(commandName(m)))).map((m) => m.id));
  const quick = threadList((text, root) => QUICK.includes(commandOf(text)) && root === last(), "");
  const output = threadList((text) => CODE.includes(commandOf(text)), "");
  return {
    page: [
      header("System"),
      h("div", { class: "panel stats" }, [cpu, ram, disk, net].map((s) => s.node)),
      h("div", { class: "row" }, button("Statistics", "stats"), button("Log", "log"), button("Ping", "ping"), button("Restart and update", "restart")),
      quick.node,
      section("Run on the server", output.clear, form, output.node),
    ],
    sync: () => {
      quick.sync();
      output.sync();
    },
    leave: stopMachine,
  };
}

function commandsPage() {
  const filter = h("input", { class: "field", type: "search", placeholder: "Find a command", "aria-label": "Find a command" });
  const list = h("div", { class: "panel list" });
  const none = h("p", { class: "empty", hidden: true }, "No command matches.");
  const history = threadList(() => true, "Nothing yet.");
  const answers = [];

  function commandRow(command) {
    const box = h("div", { class: "run", hidden: true });
    const toggle = h("button", { type: "button", class: "btn quiet slim", "aria-expanded": "false" }, "Use");
    toggle.addEventListener("click", () => {
      box.hidden = !box.hidden;
      toggle.setAttribute("aria-expanded", String(!box.hidden));
      if (!box.children.length) box.append(...form());
      if (!box.hidden) box.querySelector("textarea").focus();
    });
    const form = () => {
      const text = h("textarea", { class: "field code", rows: 1, "aria-label": `Text after /${command.name}`, placeholder: command.argument || "Optional text" });
      text.style.minHeight = "42px";
      const file = h("input", { type: "file", "aria-label": "File the command is about", class: "small" });
      const go = h("button", { type: "submit", class: "btn main slim" }, "Run");
      let root = 0;
      const answer = threadList((_, id) => id === root, "");
      answer.sync();
      answers.push(answer);
      const node = h("form", { class: "stack" }, text, h("div", { class: "row" }, go, file));
      text.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey) return;
        event.preventDefault();
        node.requestSubmit();
      });
      node.addEventListener("submit", (event) => {
        event.preventDefault();
        attempt(async () => {
          const sent = file.files[0] ? await upload(file.files[0]) : null;
          root = await run(`${command.command} ${text.value}`, { uploads: sent ? [sent.id] : [] });
          file.value = "";
          answer.sync();
          // the end of the answer may be under the edge of the screen
          setTimeout(() => box.scrollIntoView({ block: "nearest", behavior: "smooth" }), 400);
        }, go);
      });
      return [node, answer.node];
    };
    return h(
      "div",
      { class: "command" },
      h("div", {}, h("code", {}, `/${command.command}`), command.aliases.length ? h("span", { class: "soft small" }, ` or /${command.aliases.join(", /")}`) : null),
      h("div", { class: "about small soft" }, command.help || "No description from the bot."),
      toggle,
      box,
    );
  }
  const rows = bot.commands.map((command) => ({ command, node: commandRow(command) }));
  list.append(...rows.map((r) => r.node));
  filter.addEventListener("input", () => {
    const word = filter.value.trim().toLowerCase().replace(/^\//, "");
    for (const { command, node } of rows) node.hidden = !`${command.name} ${command.aliases.join(" ")} ${command.help}`.toLowerCase().includes(word);
    list.hidden = rows.every(({ node }) => node.hidden);
    none.hidden = !list.hidden;
  });
  const all = h("div", { class: "stack" }, filter, none, list);
  const past = section("Everything you ran", history.clear, history.node);
  past.hidden = true;
  const tabs = segments(
    [
      { id: "all", name: "All" },
      { id: "past", name: "History" },
    ],
    "all",
    (id) => {
      all.hidden = id !== "all";
      past.hidden = id === "all";
    },
    "Commands",
  );
  return {
    page: [header("Commands", tabs), all, past],
    sync: () => {
      history.sync();
      for (const answer of answers) answer.sync();
    },
  };
}

// ------------------------------------------------------------------ frame

const PAGES = [
  { id: "downloads", name: "Downloads", sign: "down", make: downloadsPage },
  { id: "search", name: "Search", sign: "search", make: searchPage },
  { id: "rss", name: "RSS", sign: "rss", make: rssPage },
  { id: "settings", name: "Settings", sign: "sliders", make: settingsPage },
  { id: "system", name: "System", sign: "terminal", make: systemPage },
  { id: "commands", name: "Commands", sign: "list", make: commandsPage },
];

function openFrame() {
  const main = h("main", { class: "page" });
  const count = h("span", { class: "count num", hidden: true });
  const state = h("span", { class: "link-state" }, "Connected");
  const nav = h(
    "nav",
    { class: "nav", "aria-label": "Pages" },
    PAGES.map((p) => h("a", { href: `#${p.id}` }, icon(p.sign), h("span", {}, p.name), p.id === "downloads" && count)),
  );
  const speed = h("div", { class: "num" });
  const free = h("div", { class: "num" });
  const dark = () => (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
  const small = (sign, label, onclick) => h("button", { type: "button", class: "btn quiet square", title: label, "aria-label": label, onclick }, icon(sign));
  app.replaceChildren(
    h(
      "div",
      { class: "shell" },
      h(
        "div",
        { class: "side" },
        h("div", { class: "brand" }, h("img", { src: "/static/icon.svg", alt: "" }), h("div", {}, h("b", { class: "clip" }, `@${bot.features.bot}`), state)),
        nav,
        h("div", { class: "glance" }, speed, free),
        h(
          "div",
          { class: "who" },
          h("b", { class: "clip" }, bot.username),
          small("moon", "Light or dark", () => {
            const theme = dark() ? "light" : "dark";
            document.documentElement.dataset.theme = theme;
            remember("theme", theme);
          }),
          small("exit", "Sign out", () => attempt(() => post("/api/logout").then(() => location.reload()))),
        ),
      ),
      main,
    ),
  );

  const syncFrame = () => {
    count.textContent = live.tasks.length;
    count.hidden = !live.tasks.length;
    const m = live.machine;
    if (!m) return;
    speed.textContent = `↓ ${size(m.down)}/s   ↑ ${size(m.up)}/s`;
    free.textContent = `${size(m.free)} free on disk`;
  };
  const show = () => {
    const page = PAGES.find((p) => `#${p.id}` === location.hash) || PAGES[0];
    leavePage();
    for (const a of nav.children) {
      if (a.hash === `#${page.id}`) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
    const { page: nodes, sync, leave } = page.make();
    main.replaceChildren(...nodes);
    document.title = `${page.name} · @${bot.features.bot}`;
    window.scrollTo(0, 0);
    sync();
    // a "Select Files" link of the bot that was opened from Telegram
    const gid = location.hash.match(/^#files=(\w+)$/)?.[1];
    if (gid) {
      history.replaceState(null, "", "#downloads");
      chooseFiles(gid);
    }
    // the machine's numbers change every 2 seconds, the page doesn't need them
    const stop = watch((type) => type !== "machine" && sync());
    leavePage = () => {
      stop();
      leave?.();
    };
  };
  const stopFrame = watch(syncFrame);
  window.onhashchange = show;

  connect(() => {
    state.textContent = "Reconnecting…";
    state.classList.add("off");
    setTimeout(async () => {
      stopFrame();
      leavePage();
      leavePage = () => {};
      await begin(true);
    }, 2000);
  });
  // draw once the first state is here, so menus that are open are found
  const stopFirst = watch((type) => {
    if (type !== "hello") return;
    stopFirst();
    show();
    syncFrame();
  });
}

function waitScreen(title, text) {
  app.replaceChildren(h("div", { class: "gate" }, h("div", {}, h("img", { src: "/static/icon.svg", alt: "" }), h("div", { class: "intro" }, h("h1", {}, title), h("p", { class: "soft" }, text)))));
}

function signIn() {
  const username = h("input", { class: "field", name: "username", autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true });
  const password = h("input", { class: "field", type: "password", name: "password", autocomplete: "current-password", required: true });
  const show = h("button", { type: "button", class: "btn quiet slim", "aria-label": "Show the password" }, "Show");
  show.addEventListener("click", () => {
    const hidden = password.type === "password";
    password.type = hidden ? "text" : "password";
    show.textContent = hidden ? "Hide" : "Show";
    show.setAttribute("aria-label", `${hidden ? "Hide" : "Show"} the password`);
  });
  const problem = h("p", { class: "error", role: "alert", hidden: true });
  const button = h("button", { type: "submit", class: "btn main" }, "Sign in");
  const form = h(
    "form",
    {},
    h("img", { src: "/static/icon.svg", alt: "" }),
    h("div", { class: "intro" }, h("h1", {}, "Mirror bot"), h("p", { class: "soft" }, "Sign in to manage your downloads.")),
    h("div", { class: "fields" }, h("label", { class: "named" }, h("span", {}, "Username"), username), h("div", { class: "named" }, h("span", {}, h("label", { for: "password" }, "Password")), h("div", { class: "secret" }, password, show))),
    problem,
    button,
  );
  password.id = "password";
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    button.disabled = true;
    problem.hidden = true;
    try {
      await post("/api/login", { username: username.value, password: password.value });
      begin();
    } catch (error) {
      problem.textContent = error.message;
      problem.hidden = false;
      button.disabled = false;
      password.select();
    }
  });
  app.replaceChildren(h("div", { class: "gate" }, form));
  username.focus();
}

async function begin(again = false) {
  try {
    const session = await get("/api/session");
    if (!session.signed_in) return signIn();
    if (session.ready) {
      bot = await get("/api/commands");
      return openFrame();
    }
    waitScreen("The bot is starting", "This page opens by itself in a moment.");
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    waitScreen(again ? "Connection lost" : "The bot can't be reached", "Trying again every few seconds.");
  }
  setTimeout(() => begin(again), 2500);
}

describeWith(describe);
begin();
