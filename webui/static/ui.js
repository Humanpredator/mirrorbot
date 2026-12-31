// Small helpers shared by the pages.

/** h("div", {class: "x", onclick: f}, child, "text") */
export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== "string") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

const PATHS = {
  down: "M12 4v11m-5-5 5 5 5-5M5 20h14",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm5-2 4 4",
  rss: "M5 11a8 8 0 0 1 8 8M5 5a14 14 0 0 1 14 14M6 19a1 1 0 1 0 0-2 1 1 0 0 0 0 2",
  sliders: "M4 7h9m4 0h3M4 17h3m4 0h9M15 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM9 19.500a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z",
  terminal: "M5 7l5 5-5 5M12 18h7",
  list: "M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01",
  close: "M6 6l12 12M18 6 6 18",
  plus: "M12 5v14M5 12h14",
  tune: "M4 7h16M7 12h10M10 17h4",
  cloud: "M7 18a4 4 0 0 1-.6-7.95 6 6 0 0 1 11.4 1A3.5 3.5 0 0 1 17.5 18Z",
  send: "M20 4 3 11l6 2.500L11.5 20 20 4Zm0 0L9 13.5",
  file: "M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7l-4-4Zm0 0v4h4",
  moon: "M20 14.500A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.500Z",
  exit: "M14 4H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h8M10 12h10m-3-3 3 3-3 3",
};

export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}

export function toast(text, { error = false, long = false } = {}) {
  const box = document.getElementById("toasts");
  const node = h("div", { class: error ? "toast error" : "toast" }, text);
  box.append(node);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => node.remove(), error || long ? 7000 : 3500);
}

export function size(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = 0;
  while (bytes >= 1024 && n < units.length - 1) {
    bytes /= 1024;
    n += 1;
  }
  return `${bytes < 10 && n ? bytes.toFixed(1) : Math.round(bytes)} ${units[n]}`;
}

export function duration(seconds) {
  const d = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${hours}h`;
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** A button that asks once more before it does something final. */
export function confirmButton(label, question, action, className = "btn slim danger") {
  let timer = 0;
  const button = h("button", { type: "button", class: className }, label);
  button.addEventListener("click", () => {
    if (!timer) {
      button.textContent = question;
      timer = setTimeout(() => {
        timer = 0;
        button.textContent = label;
      }, 4000);
      return;
    }
    clearTimeout(timer);
    timer = 0;
    button.textContent = label;
    action(button);
  });
  return button;
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function read(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.error || `Error ${response.status}`, response.status);
  return data;
}

async function send(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw new ApiError("The server can't be reached.", 0);
  }
  return read(response);
}

export const get = (url) => send(url);

export const post = (url, body = {}) =>
  send(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-WebUI": "1" },
    body: JSON.stringify(body),
  });

/** fetch can't report upload progress, so this one uses XMLHttpRequest. */
export function upload(file, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", `/api/upload?name=${encodeURIComponent(file.name)}`);
    request.setRequestHeader("X-WebUI", "1");
    request.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    request.onerror = () => reject(new ApiError(`${file.name} could not be uploaded.`, 0));
    request.onload = () => {
      let data = {};
      try {
        data = JSON.parse(request.responseText);
      } catch {
        /* a proxy answered with its own error page */
      }
      if (request.status === 200) resolve(data);
      else if (request.status === 413) reject(new ApiError(`${file.name} is too big for your proxy.`, 413));
      else reject(new ApiError(data.error || `${file.name} could not be uploaded.`, request.status));
    };
    request.send(file);
  });
}
