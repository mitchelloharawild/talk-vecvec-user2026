// Adds the credits for Unsplash photos used by a talk to unsplash.yml, the
// project's cache of photo metadata.
//
//   quarto run _extensions/<owner>/unsplash-credits/unsplash-fetch.ts [dir] [--file path]
//
// Scans the .qmd files under `dir` (default: the current directory) for images
// named `<name>-<id>-unsplash.<jpg|jpeg|webp>`, and for ids missing from
// `unsplash.yml` fetches the photographer and description from the Unsplash
// API (one request per missing photo; none if nothing is missing). Needs the
// UNSPLASH_ACCESS environment variable (an Unsplash access key), which is sent
// only in the Authorization header. Without it, lists the missing ids and
// exits with status 1; photos that fail to fetch give a non-zero exit.
//
// Pre-render mode, for `project: pre-render:` in _quarto.yml:
//
//   project:
//     pre-render: _extensions/mitchelloharawild/unsplash-credits/unsplash-fetch.ts
//
// It is used when Quarto's pre-render environment is present
// (QUARTO_PROJECT_INPUT_FILES, the documents about to be rendered) or with
// the --pre-render flag. It scans only the documents being rendered (all the
// project's .qmd files if the list is unavailable), and never fails the
// render: a missing key, a network error or an HTTP error is a message, and
// the exit status is 0.
//
// UNSPLASH_API_BASE overrides the API address (default https://api.unsplash.com),
// which is only useful for testing against a stub server.

const IMAGE_RE =
  /[^\/"'()\[\]<>=\s]+?-([A-Za-z0-9_-]{11})-unsplash\.(?:jpe?g|webp)(?![A-Za-z0-9])/gi;
const SKIP_DIRS = new Set(["_site", "_freeze", "_hub", "_extensions", "node_modules", ".git", "renv"]);

function parseArgs(args: string[]) {
  let dir = ".";
  let file: string | undefined;
  let preFlag = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--pre-render") preFlag = true;
    else if (args[i] === "--file") file = args[++i];
    else if (args[i].startsWith("--file=")) file = args[i].slice(7);
    else dir = args[i];
  }
  return { dir, fileArg: file, preFlag };
}

function* qmdFiles(dir: string): Generator<string> {
  for (const entry of Deno.readDirSync(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) yield* qmdFiles(path);
    } else if (entry.isFile && entry.name.endsWith(".qmd")) {
      yield path;
    }
  }
}

function findIds(paths: Iterable<string>): string[] {
  const ids: string[] = [];
  for (const path of paths) {
    let text: string;
    try {
      text = Deno.readTextFileSync(path);
    } catch (_) {
      continue; // a listed document that is not readable text
    }
    for (const m of text.matchAll(IMAGE_RE)) {
      if (!ids.includes(m[1])) ids.push(m[1]);
    }
  }
  return ids;
}

function knownIds(file: string): Set<string> {
  const known = new Set<string>();
  let text = "";
  try {
    text = Deno.readTextFileSync(file);
  } catch (_) {
    return known;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(?:"([^"]+)"|'([^']+)'|([^\s#:][^:]*)):\s*(?:#.*)?$/);
    if (m) known.add(m[1] ?? m[2] ?? m[3]);
  }
  return known;
}

const q = (s: string) => JSON.stringify(s.replace(/\s+/g, " ").trim()); // valid YAML double-quoted

async function fetchCredit(base: string, key: string, id: string) {
  const res = await fetch(`${base}/photos/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Client-ID ${key}`, "Accept-Version": "v1" },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const photo = await res.json();
  const name = photo?.user?.name;
  if (!name) throw new Error("response has no user name");
  const username = photo.user.username;
  const profile = photo.user.links?.html ??
    (username ? `https://unsplash.com/@${username}` : "");
  return { name, profile, description: photo.description ?? "" };
}

// Messages never carry the key: it is only in the request header, but any
// error text is scrubbed of it as well.
function safe(e: unknown, key: string | undefined): string {
  let m = e instanceof Error ? e.message : String(e);
  if (key) m = m.split(key).join("***");
  return m;
}

const { dir, fileArg, preFlag } = parseArgs(Deno.args);
const inputFiles = Deno.env.get("QUARTO_PROJECT_INPUT_FILES");
const preRender = preFlag || inputFiles !== undefined;
const projectDir = preRender ? (Deno.env.get("QUARTO_PROJECT_DIR") ?? dir) : dir;

let ids: string[];
if (preRender) {
  const listed = (inputFiles ?? "").split(/\r?\n/).map((f) => f.trim())
    .filter((f) => f.toLowerCase().endsWith(".qmd"))
    .map((f) => (f.startsWith("/") ? f : `${projectDir}/${f}`));
  ids = findIds(listed.length > 0 ? listed : qmdFiles(projectDir));
} else {
  ids = findIds(qmdFiles(dir));
}
const file = fileArg ?? `${preRender ? projectDir : dir}/unsplash.yml`;
const known = knownIds(file);
const missing = ids.filter((id) => !known.has(id));
const exitCode = (n: number) => (preRender ? 0 : n);

if (!preRender) {
  console.log(`${ids.length} Unsplash photo(s) in ${dir}, ${missing.length} missing from ${file}.`);
}
if (missing.length === 0) Deno.exit(0); // nothing to fetch: no network call

const key = Deno.env.get("UNSPLASH_ACCESS");
if (!key) {
  if (preRender) {
    console.log(
      `unsplash-credits: ${missing.length} photo(s) not in ${file}: ${missing.join(", ")}. ` +
        `Set UNSPLASH_ACCESS and run \`quarto run <path to>/unsplash-fetch.ts\` to fetch them.`,
    );
    Deno.exit(0);
  }
  console.error(
    `UNSPLASH_ACCESS is not set, so the credits cannot be fetched. Missing ids:\n` +
      missing.map((id) => `  ${id}`).join("\n") +
      `\nSet UNSPLASH_ACCESS to an Unsplash access key and run this script again.`,
  );
  Deno.exit(1);
}

const base = (Deno.env.get("UNSPLASH_API_BASE") ?? "https://api.unsplash.com").replace(/\/+$/, "");
let out = "";
try {
  const existing = Deno.readTextFileSync(file);
  if (existing.length > 0 && !existing.endsWith("\n")) out += "\n";
} catch (_) {
  out += "# Credits for Unsplash photos, keyed by photo id. Added by unsplash-fetch.ts;\n" +
    "# edit by hand if needed. Used by the unsplash-credits filter.\n";
}

let failed = 0;
let added = 0;
for (const id of missing) {
  try {
    const c = await fetchCredit(base, key, id);
    out += `${q(id)}:\n  name: ${q(c.name)}\n  profile: ${q(c.profile)}\n  description: ${q(c.description)}\n`;
    added++;
    console.log(`  added ${id}: ${c.name}`);
  } catch (e) {
    failed++;
    const log = preRender ? console.log : console.error;
    log(`  ${preRender ? "warning: " : ""}failed ${id}: ${safe(e, key)}`);
  }
}
if (added > 0) {
  try {
    Deno.writeTextFileSync(file, out, { append: true });
  } catch (e) {
    console.error(`unsplash-credits: could not write ${file}: ${safe(e, key)}`);
    Deno.exit(exitCode(1));
  }
}
if (failed > 0) {
  console.error(`${failed} photo(s) could not be fetched.`);
  Deno.exit(exitCode(1));
}
