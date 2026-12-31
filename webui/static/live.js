// Everything the bot sends: its messages, the running tasks and notices.
import { ApiError, confirmButton, get, h, icon, post, size, toast, upload } from "./ui.js";

export const live = {
  messages: new Map(),
  tasks: [],
  machine: null,
  watchers: new Set(),
};

let source = null;

export function connect(onLost) {
  source?.close();
  source = new EventSource("/api/events");
  const on = (type, action) =>
    source.addEventListener(type, (event) => {
      action(JSON.parse(event.data));
      for (const watcher of [...live.watchers]) watcher(type);
    });
  on("hello", (data) => {
    live.messages = new Map(data.messages.map((m) => [m.id, m]));
    live.tasks = data.tasks;
    live.machine = data.machine;
  });
  on("message", (m) => {
    live.messages.set(m.id, m);
    openExpectedFiles(m);
  });
  on("removed", ({ id }) => live.messages.delete(id));
  on("tasks", (tasks) => (live.tasks = tasks));
  on("machine", (machine) => (live.machine = machine));
  on("notice", ({ text, alert }) => toast(text, { long: alert }));
  source.onerror = () => {
    source.close();
    onLost();
  };
}

/** Calls `action` after every change, until the page is left. */
export function watch(action) {
  live.watchers.add(action);
  return () => live.watchers.delete(action);
}

export async function attempt(action, button) {
  if (button) button.disabled = true;
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    toast(error.message, { error: true });
    return null;
  } finally {
    if (button) button.disabled = false;
  }
}

/** Runs a command and returns the id its replies belong to. */
export const run = (text, more = {}) => post("/api/run", { text, ...more }).then((r) => r.id);

const press = (data, message, button) => attempt(() => post("/api/press", { data, message }), button);

// ---------------------------------------------------------- choose files

const filesLink = (b) => b.url && new URL(b.url, location.href).pathname === "/app/files" && new URL(b.url, location.href).searchParams.get("gid");
let openFilesUntil = 0;

/** The next torrent that asks which files to load opens the list by itself. */
export const expectFiles = () => (openFilesUntil = Date.now() + 180000);

function openExpectedFiles(message) {
  const link = message.buttons.flat().map(filesLink).find(Boolean);
  if (!link || Date.now() > openFilesUntil || document.hidden || document.querySelector("dialog")) return;
  openFilesUntil = 0;
  chooseFiles(link, message);
}

/** Lists the files of a torrent. `message` is the one of the bot that asks. */
export async function chooseFiles(gid, message = null) {
  const answer = await attempt(() => get(`/api/selection/${encodeURIComponent(gid)}`));
  if (!answer) return;
  const { files } = answer;
  const leaves = (items) => items.flatMap((i) => (i.type === "folder" ? leaves(i.children) : [i]));
  const all = leaves(files);
  const boxes = [];
  const total = h("span", { class: "hint num" });
  const go = h("button", { type: "button", class: "btn main" }, "Download");
  const sync = () => {
    for (const { box, items } of boxes) {
      const on = items.filter((i) => i.selected).length;
      box.checked = on > 0 && on === items.length;
      box.indeterminate = on > 0 && on < items.length;
    }
    const on = all.filter((i) => i.selected);
    total.textContent = `${on.length} of ${all.length} files, ${size(on.reduce((sum, i) => sum + i.size, 0))}`;
    go.disabled = !on.length;
  };
  const check = (items, className, name, more) => {
    const box = h("input", { type: "checkbox" });
    box.addEventListener("change", () => {
      for (const item of items) item.selected = box.checked;
      sync();
    });
    boxes.push({ box, items });
    return h("label", { class: className }, box, h("span", {}, name), more);
  };
  const tree = (items) =>
    h(
      "div",
      { class: "tree" },
      items.map((i) =>
        i.type === "folder"
          ? h("div", {}, check(leaves(i.children), "folder", i.name), tree(i.children))
          : check([i], "", i.name, h("span", { class: "hint num" }, size(i.size))),
      ),
    );
  const close = h("button", { type: "button", class: "btn quiet square", "aria-label": "Close" }, icon("close"));
  const mark = (on) => () => {
    for (const item of all) item.selected = on;
    sync();
  };
  const dialog = h(
    "dialog",
    { "aria-label": "Choose files" },
    h("div", { class: "dialog-head" }, h("h2", {}, "Choose files"), close),
    tree(files),
    h(
      "div",
      { class: "dialog-foot" },
      h("div", { class: "row" }, h("button", { type: "button", class: "btn quiet slim", onclick: mark(true) }, "All"), h("button", { type: "button", class: "btn quiet slim", onclick: mark(false) }, "None"), total),
      go,
    ),
  );
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (event) => event.target === dialog && dialog.close());
  go.addEventListener("click", () =>
    attempt(async () => {
      await post(`/api/selection/${encodeURIComponent(gid)}`, { files });
      const done = message?.buttons.flat().find((b) => b.data?.startsWith("sel done"))?.data;
      await post("/api/press", { data: done || `sel done ${gid.length > 25 ? gid.slice(0, 12) : gid} ${gid}`, message: message?.id });
      dialog.close();
    }, go).then(sync),
  );
  document.body.append(dialog);
  sync();
  dialog.showModal();
}

// ---------------------------------------------------------------- replies

const FOOT = /^(back|close|cancel|view|edit|\d+|[<>◀▶«»⏪⏩]+|prev(ious)?|next)$/i;

function keyboard(message) {
  if (!message.buttons.length) return null;
  const key = (b, foot) => {
    const look = `btn ${foot ? "quiet slim" : ""} ${b.style}`;
    const gid = filesLink(b);
    if (gid) return h("button", { type: "button", class: look, onclick: (e) => attempt(() => chooseFiles(gid, message), e.currentTarget) }, b.text);
    if (b.url) return h("a", { class: look, href: b.url, target: "_blank", rel: "noopener noreferrer" }, b.text);
    return h("button", { type: "button", class: look, onclick: (e) => press(b.data, message.id, e.currentTarget) }, b.text);
  };
  const all = message.buttons.flat();
  const small = all.filter((b) => FOOT.test(b.text.trim()));
  const big = all.filter((b) => !small.includes(b));
  return h("div", { class: "keys" }, big.length > 0 && h("div", { class: "grid" }, big.map((b) => key(b))), small.length > 0 && h("div", { class: "foot" }, small.map((b) => key(b, true))));
}

function answerForm(message) {
  const text = h("textarea", { class: "field code", rows: 2, "aria-label": "Your answer", placeholder: "Type the value" });
  text.style.minHeight = "42px";
  const picker = h("input", { type: "file", hidden: true });
  const left = h("span", { class: "hint num" });
  const save = h("button", { type: "submit", class: "btn main slim" }, "Save");
  const form = h(
    "form",
    { class: "answer" },
    text,
    h(
      "div",
      { class: "row" },
      save,
      h("button", { type: "button", class: "btn slim", onclick: () => picker.click() }, icon("file"), "Send a file"),
      left,
      picker,
    ),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (text.value.trim()) attempt(() => post("/api/answer", { text: text.value }), save);
  });
  text.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  picker.addEventListener("change", () => {
    const [file] = picker.files;
    if (file) attempt(async () => post("/api/answer", { upload: (await upload(file)).id }), save);
  });
  const tick = () => {
    const seconds = Math.max(0, message.awaiting - Math.floor(Date.now() / 1000));
    left.textContent = `The bot waits ${Math.min(seconds, 60)} s`;
  };
  tick();
  const timer = setInterval(() => (form.isConnected ? tick() : clearInterval(timer)), 1000);
  setTimeout(() => form.isConnected && text.focus({ preventScroll: true }), 0);
  return form;
}

function attachment(file) {
  const url = `/api/files/${file.id}`;
  if (file.image) return h("div", { class: "attached" }, h("img", { src: url, alt: file.name }));
  const box = h("div", { class: "stack" });
  const show = h("button", { type: "button", class: "btn slim" }, "Show");
  show.addEventListener("click", () =>
    attempt(async () => {
      const response = await fetch(url);
      if (!response.ok) throw new ApiError("This file is gone.", response.status);
      // the end of a log is what matters
      const text = (await response.text()).slice(-200000);
      box.querySelector(".log")?.remove();
      const log = h("pre", { class: "log", tabindex: "0" }, text);
      box.append(log);
      log.scrollTop = log.scrollHeight;
    }, show),
  );
  const readable = /\.(txt|log|json|py|conf|ini)$/i.test(file.name) && file.size < 20e6;
  box.append(
    h(
      "div",
      { class: "attached" },
      icon("file"),
      h("b", {}, file.name),
      h("span", { class: "hint" }, size(file.size)),
      readable && show,
      h("a", { class: "btn slim", href: url, download: file.name }, "Download"),
    ),
  );
  return box;
}

function messageView(message) {
  const text = h("div", { class: "message-text" });
  text.innerHTML = message.html.trim(); // cleaned by the server, see markup.py
  text.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-press]");
    if (chip) press(chip.dataset.press, message.id, chip);
  });
  const awaiting = message.awaiting * 1000 > Date.now();
  return h(
    "div",
    { class: "message" },
    message.html.trim() && text,
    message.file && attachment(message.file),
    awaiting && answerForm(message),
    keyboard(message),
  );
}

/** Puts `nodes` into `box`. Nodes already in place are not touched, so they
 *  keep their scroll position and what is being typed in them. */
function place(box, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...box.children]) if (!wanted.has(child)) child.remove();
  nodes.forEach((node, i) => box.children[i] !== node && box.insertBefore(node, box.children[i] || null));
}

/** For a list of links the bot repeats the command for each one. */
const isEcho = (m) => m.html.startsWith("/");
const replies = (root) => [...live.messages.values()].filter((m) => m.root === root && !m.mine && m.kind !== "status" && !isEcho(m));

/** The id that stops the rest of a list, the bot writes it in those. */
const listId = (root) => {
  const last = [...live.messages.values()].filter((m) => m.root === root && !m.mine && isEcho(m)).pop();
  return last?.html.match(/Cancel Multi: <code>\/\S+ (\S+?)<\/code>/)?.[1];
};

/** Keeps the replies to one command up to date inside `box`. Messages that
 *  didn't change stay as they are, so typing in one is never interrupted. */
function syncReplies(box, root) {
  const shown = new Map([...box.children].map((node) => [node.dataset.id, node]));
  const wanted = replies(root).map((message) => {
    const key = JSON.stringify(message);
    const old = shown.get(String(message.id));
    if (old && old.message === key) return old;
    const node = messageView(message);
    node.dataset.id = message.id;
    node.message = key;
    return node;
  });
  place(box, wanted);
  return wanted.length;
}

/** Running, with nothing to read yet: the task list already shows it. */
export const onlyRunning = (root) => live.tasks.some((t) => t.root === root) && !replies(root).length;

export const commandName = (message) => {
  const text = document.createElement("div");
  text.innerHTML = message?.html || "";
  return text.textContent.replace(/^\//, "");
};

let describe = (text) => ({ what: text, where: "" });
/** `f` turns a command into the words shown for it. */
export const describeWith = (f) => (describe = f);

/** One command and everything the bot answered to it. */
function threadView(root) {
  const body = h("div", { class: "replies" });
  const empty = h("p", { class: "soft" }, "Working on it…");
  const box = h("div", { class: "replies" }, empty);
  const title = h("div", { class: "title clip" });
  const time = h("time");
  const stop = h("button", { type: "button", class: "btn quiet slim danger", hidden: true }, "Stop the rest");
  stop.addEventListener("click", () => attempt(() => run(`cancel ${listId(root)}`), stop));
  const remove = h("button", { type: "button", class: "btn quiet square", "aria-label": "Remove from this page", title: "Remove from this page", onclick: () => attempt(() => post("/api/dismiss", { roots: [root] })) }, icon("close"));
  const node = h("article", { class: "thread" }, h("div", { class: "thread-head" }, title, stop, time, remove), body, box);
  const sync = () => {
    const command = live.messages.get(root);
    if (command && title.dataset.for !== `${root}${command.about}`) {
      title.dataset.for = `${root}${command.about}`;
      const text = commandName(command);
      const { what, where } = command.mine || isEcho(command) ? describe(text, command.about) : { what: "Message from the bot", where: "" };
      title.replaceChildren(what, where && h("span", {}, `  ${where}`));
      title.title = command.mine ? `/${text}` : "";
      time.textContent = new Date(command.time * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } else if (!title.textContent) title.textContent = "Message from the bot";
    stop.hidden = !listId(root);
    const count = syncReplies(body, root);
    body.hidden = !count;
    box.hidden = count > 0;
  };
  return { node, sync };
}

/** The commands `filter` accepts, newest first. */
export function threadList(filter, emptyText) {
  const views = new Map();
  const list = h("div", { class: "panel list" });
  const none = h("div", { class: "panel empty" }, emptyText);
  const clear = h("button", { type: "button", class: "btn quiet slim", onclick: () => attempt(() => post("/api/dismiss", { roots: roots() })) }, "Clear");
  const roots = () => {
    const found = new Set();
    for (const m of live.messages.values()) {
      const command = live.messages.get(m.root);
      if (m.kind === "status" && !command) continue;
      if (filter(command ? commandName(command) : "", m.root)) found.add(m.root);
    }
    return [...found].sort((a, b) => b - a);
  };
  const sync = () => {
    const current = roots();
    for (const root of views.keys()) if (!current.includes(root)) views.delete(root);
    const nodes = current.map((root) => {
      if (!views.has(root)) views.set(root, threadView(root));
      const view = views.get(root);
      view.sync();
      return view.node;
    });
    place(list, nodes);
    list.hidden = !nodes.length;
    none.hidden = !emptyText || nodes.length > 0;
    clear.hidden = !nodes.length;
    node.hidden = list.hidden && none.hidden;
  };
  const node = h("div", {}, none, list);
  return { node, clear, sync };
}

/** A menu of the bot that is opened by a command, like its settings. */
export function menuView(command, openLabel) {
  let root = 0;
  const body = h("div", { class: "replies" });
  const open = h("button", { type: "button", class: "btn", onclick: () => start(open) }, openLabel);
  const closed = h("div", { class: "pad" }, h("div", {}, open));
  const node = h("div", { class: "panel menu" }, body, closed);
  const start = (button) =>
    attempt(async () => {
      root = await run(command);
      sync();
    }, button);
  const sync = () => {
    if (!root) {
      // one opened earlier, maybe on another device
      for (const m of live.messages.values()) if (m.mine && commandName(m) === command && replies(m.root).length) root = m.root;
    }
    const count = root ? syncReplies(body, root) : 0;
    closed.hidden = count > 0;
    return count;
  };
  return { node, sync, start };
}

// ------------------------------------------------------------------ tasks

const STATES = {
  Download: "Downloading",
  Upload: "Uploading",
  Clone: "Copying",
  QueueDl: "Waiting to download",
  QueueUp: "Waiting to upload",
  Pause: "Paused",
  Archive: "Zipping",
  Extract: "Extracting",
  Split: "Splitting",
  CheckUp: "Checking",
  Seed: "Seeding",
  SamVid: "Making a sample",
  Convert: "Converting",
  FFmpeg: "Running FFmpeg",
};
// tools that only move the result, "to Telegram" already says it
const TOOL_NAMES = { telegram: "", system: "", qbittorrent: "qBittorrent", sabnzbd: "SABnzbd", jdownloader: "JDownloader", gDriveApi: "Google Drive" };
const QUIET = new Set(["QueueDl", "QueueUp", "Pause"]);
const FORCE = { run: "Start now", fd: "Download now", fu: "Upload when ready" };

function taskView() {
  const name = h("div", { class: "task-name" });
  const percent = h("span", { class: "task-percent num" });
  const fill = h("i");
  const bar = h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, fill);
  const facts = h("div", { class: "facts num" });
  const actions = h("div", { class: "actions" });
  const node = h("article", { class: "task" }, h("div", { class: "task-top" }, name, percent), bar, h("div", { class: "task-bottom" }, facts, actions));
  let signature = "";
  const sync = (task) => {
    name.textContent = task.name || "Getting the name…";
    percent.textContent = task.progress ? `${Math.floor(task.percent)}%` : "";
    node.classList.toggle("waiting", QUIET.has(task.state));
    bar.hidden = !task.progress;
    bar.setAttribute("aria-valuenow", task.percent);
    bar.setAttribute("aria-label", `Progress of ${task.name}`);
    fill.style.width = `${task.percent}%`;
    const seeding = task.state === "Seed";
    const known = (value) => value && value !== "-" && value !== "0" && !/^0B/.test(value);
    const parts = [
      h("span", { class: "state" }, STATES[task.status] || task.status),
      known(task.size) && h("span", {}, task.progress && known(task.done) ? `${task.done} of ${task.size}` : task.size),
      known(task.speed) && h("span", {}, task.speed),
      known(task.eta) && h("span", {}, seeding ? `for ${task.eta}` : `${task.eta} left`),
      task.seeders !== undefined && h("span", {}, `${task.seeders} seeders, ${task.leechers} leechers`),
      seeding && h("span", {}, `Ratio ${task.ratio}, ${task.uploaded} sent`),
      task.part && h("span", {}, task.part),
      h("span", {}, [TOOL_NAMES[task.tool] ?? task.tool, task.clone ? "" : task.leech ? "to Telegram" : "to cloud"].filter(Boolean).join(" ")),
    ];
    facts.replaceChildren(...parts.filter(Boolean));
    const next = JSON.stringify([task.gid, task.select, task.force]);
    if (next === signature) return;
    signature = next;
    const button = (label, data, before) =>
      h("button", { type: "button", class: "btn quiet slim", onclick: (e) => (before?.(), press(data, null, e.currentTarget)) }, label);
    actions.replaceChildren(
      ...task.force.map((kind) => button(FORCE[kind] || kind, `force ${kind} ${task.gid}`)),
      ...(task.select ? [button("Choose files", `sel select ${task.gid}`, expectFiles)] : []),
      confirmButton("Cancel", "Cancel this task?", (b) => press(`cancel conf ${task.gid}`, null, b), "btn quiet slim danger"),
    );
  };
  return { node, sync };
}

export function taskList() {
  const views = new Map();
  const list = h("div", { class: "panel list" });
  const sync = () => {
    // a task's id changes while it moves on, so rows go by position
    const nodes = live.tasks.map((task, i) => {
      if (!views.has(i)) views.set(i, taskView());
      const view = views.get(i);
      view.sync(task);
      return view.node;
    });
    place(list, nodes);
  };
  return { node: list, sync };
}

export { get, post, upload };
