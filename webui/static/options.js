// The options of the download commands. `for` lists the tools that know one.
// An option added by a later update can always be typed in "Extra options".

export const TOOLS = [
  { id: "auto", name: "Automatic", cloud: "mirror", telegram: "leech" },
  { id: "qb", name: "qBittorrent", cloud: "qbmirror", telegram: "qbleech" },
  { id: "yt", name: "yt-dlp (video sites)", cloud: "ytdl", telegram: "ytdlleech" },
  { id: "gdl", name: "gallery-dl (picture sites)", cloud: "gallerydl", telegram: "gallerydlleech" },
  { id: "jd", name: "JDownloader", cloud: "jdmirror", telegram: "jdleech", needs: "jdownloader", missing: "JDownloader needs JD_EMAIL and JD_PASS in Bot settings." },
  { id: "nzb", name: "Usenet (SABnzbd)", cloud: "nzbmirror", telegram: "nzbleech", needs: "usenet", missing: "Usenet needs a server in Bot settings, under Sabnzbd Settings." },
  { id: "clone", name: "Copy inside the cloud", cloud: "clone" },
];

const MIRROR = ["auto", "qb", "jd", "nzb"];
const MEDIA = [...MIRROR, "yt", "gdl"];
const ALL = [...MEDIA, "clone"];

// kind: tick = on/off, text = needs a value, both = on, with a value if wanted
export const OPTIONS = [
  {
    title: "Name and place",
    items: [
      { flag: "-n", name: "New name", kind: "text", for: ALL, hint: "Doesn't work for torrents" },
      { flag: "-m", name: "Put everything in one folder", kind: "text", for: MEDIA, place: "Folder name" },
      { flag: "-up", name: "Upload to", kind: "text", for: ALL, on: "cloud", place: "remote:folder or a Drive folder id", hint: "rcl or gdl lets you pick with buttons. Also gf, bh, pd, cb…" },
      { flag: "-up", name: "Send to chat", kind: "text", for: MEDIA, on: "telegram", place: "pm, @channel or a chat id" },
      { flag: "-rcf", name: "Rclone flags", kind: "text", for: ALL, on: "cloud", place: "--buffer-size:8M|--fast-list" },
      { flag: "-ns", name: "Replace in names", kind: "text", for: MEDIA, place: "old/new|remove this" },
      { flag: "-sync", name: "Sync instead of copy", kind: "tick", for: ["clone"], hint: "Rclone only. Deletes files at the destination that the source doesn't have" },
    ],
  },
  {
    title: "Archives",
    items: [
      { flag: "-e", name: "Extract", kind: "both", for: MIRROR, place: "Password, if it has one" },
      { flag: "-z", name: "Zip", kind: "both", for: MEDIA, place: "Password, if you want one" },
      { flag: "-j", name: "Join split files", kind: "tick", for: MIRROR },
    ],
  },
  {
    title: "Torrents and tools",
    items: [
      { flag: "-s", name: "Choose files first", kind: "tick", for: MIRROR, needs: "select", missing: "Not turned on yet" },
      { flag: "-s", name: "Choose the quality", kind: "tick", for: ["yt"], hint: "Even when a default quality is set" },
      { flag: "-d", name: "Seed afterwards", kind: "both", for: MIRROR, place: "ratio:minutes, like 0.7:10" },
      { flag: "-opt", name: "Tool settings", kind: "text", for: ["yt", "gdl"], place: '{"format": "ba/b"}' },
      { flag: "-ad", name: "Use AllDebrid", kind: "tick", for: MIRROR },
      { flag: "-tb", name: "Use TorBox", kind: "tick", for: MIRROR },
    ],
  },
  {
    title: "Link access",
    items: [
      { flag: "-au", name: "User name", kind: "text", for: MIRROR },
      { flag: "-ap", name: "Password", kind: "text", for: MIRROR, hint: "Also for protected links, like Mega or GoFile" },
      { flag: "-h", name: "Headers", kind: "text", for: MIRROR, place: "key:value|key2:value2" },
    ],
  },
  {
    title: "Video and audio",
    items: [
      { flag: "-sv", name: "Make a sample", kind: "both", for: MEDIA, place: "seconds:part, like 70:5" },
      { flag: "-ss", name: "Take screenshots", kind: "both", for: MEDIA, place: "How many (10)" },
      { flag: "-cv", name: "Convert video", kind: "text", for: MEDIA, place: "mp4, or mp4 + webm flv" },
      { flag: "-ca", name: "Convert audio", kind: "text", for: MEDIA, place: "mp3, or mp3 + wav" },
      { flag: "-ff", name: "FFmpeg commands", kind: "text", for: MEDIA, place: "Name of a saved command" },
    ],
  },
  {
    title: "Telegram files",
    on: "telegram",
    items: [
      { flag: "-doc", name: "Send as documents", kind: "tick", for: MEDIA },
      { flag: "-med", name: "Send as media", kind: "tick", for: MEDIA },
      { flag: "-sp", name: "Split size", kind: "text", for: MEDIA, place: "500mb or 2gb" },
      { flag: "-t", name: "Thumbnail", kind: "text", for: MEDIA, place: "Telegram message link, or none" },
      { flag: "-tl", name: "Thumbnail layout", kind: "text", for: MEDIA, place: "3x3" },
      { flag: "-ses", name: "Keep the extension on split parts", kind: "tick", for: MIRROR },
      { flag: "-bt", name: "Send with the bot", kind: "tick", for: MEDIA },
      { flag: "-ut", name: "Send with the user account", kind: "tick", for: MEDIA },
      { flag: "-hl", name: "Use both, by file size", kind: "tick", for: MEDIA },
    ],
  },
  {
    title: "Queue",
    items: [
      { flag: "-f", name: "Skip the queue", kind: "tick", for: MEDIA },
      { flag: "-fd", name: "Skip only the download queue", kind: "tick", for: MEDIA },
      { flag: "-fu", name: "Skip only the upload queue", kind: "tick", for: MEDIA },
    ],
  },
];

const oneLine = (text) => text.replace(/\s+/g, " ").trim();

/** The command for one link, one file, or (with -b) a list of links. */
export function buildCommand(name, { link = "", bulk = false, several = 0, values = [], extra = "" }) {
  const parts = [name];
  if (bulk) parts.push("-b");
  else if (several > 1) parts.push(`-i ${several}`);
  else if (link) parts.push(oneLine(link));
  for (const { flag, value } of values) {
    parts.push(flag);
    if (typeof value === "string" && oneLine(value)) parts.push(oneLine(value));
  }
  if (oneLine(extra)) parts.push(oneLine(extra));
  return parts.join(" ");
}
