/**
 * The local (stdio) server's graph folders and output folder, as a new user
 * meets them.
 *
 * The editor's "Use in agents" panel hands out
 * `claude mcp add nanoodle -- npx -y nanoodle-mcp --graphs ~/noodles`, usually
 * before the person has saved a single workflow. A stdio server that exits at
 * startup shows up in the client as "failed to start", with the reason on a
 * stderr nobody reads. So over stdio a missing, empty or unreadable folder is
 * not fatal: the server starts with its built-in tools, says what is missing
 * (stderr, and the initialize instructions the agent reads), and watches the
 * folders, so a workflow saved there later becomes a tool without a restart.
 *
 * A hosted --serve listener keeps its hard startup errors: an operator wants a
 * typo in a merged folder list to stop the deploy, not to serve fewer tools.
 */
import { readdir, stat, mkdir, access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { graphFiles } from "./graph-files.mjs";

/**
 * A leading "~" means the home folder. A shell expands it, but an MCP client's
 * JSON config (Cursor, VS Code, Claude Desktop) passes args to the process
 * without one, so `"--graphs", "~/noodles"` would otherwise name a folder
 * called "~" under the client's working directory.
 */
export function expandHome(path, home = homedir()) {
  if (typeof path !== "string") return path;
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

/**
 * Make a --graphs folder that does not exist yet, if its parent does (the
 * editor tells people to save their workflows into ~/noodles, and a browser's
 * save dialog needs the folder to be there). Only the last segment is made, so
 * a mistyped parent path is reported instead of being built.
 * @returns {Promise<"exists"|"created"|"missing"|string>} "missing" when its
 *   parent folder does not exist either; `cannot create (CODE)` when making it
 *   failed otherwise; an error code when the path exists but cannot be used as
 *   a folder (ENOTDIR, EACCES, …).
 */
export async function prepareGraphDir(dir) {
  try {
    const s = await stat(dir);
    return s.isDirectory() ? "exists" : "ENOTDIR";
  } catch (e) {
    if (e.code !== "ENOENT") return e.code || "ERR";
  }
  try {
    await mkdir(dir);
    return "created";
  } catch (e) {
    if (e.code === "EEXIST") return "exists";
    return e.code === "ENOENT" ? "missing" : `cannot create (${e.code || "ERR"})`;
  }
}

/** The folders of `dirs` that can be listed now, in their given order (it decides name clashes). */
export async function readableGraphDirs(dirs) {
  const ok = [];
  for (const dir of dirs) {
    try { await readdir(dir); ok.push(dir); } catch { /* reported by graphDirsProblems */ }
  }
  return ok;
}

/** What is wrong with each folder that cannot be listed, as `{ dir, code }`. */
export async function graphDirsProblems(dirs) {
  const problems = [];
  for (const dir of dirs) {
    try { await readdir(dir); } catch (e) { problems.push({ dir, code: e.code || "ERR" }); }
  }
  return problems;
}

/**
 * One string that changes whenever a folder appears or disappears, or a workflow
 * file in it is added, removed or rewritten (size or mtime). Comparing two of
 * these is how the watcher decides to reload. Cheap: one readdir per folder
 * and one stat per graph file.
 */
export async function graphDirsSignature(dirs) {
  const parts = [];
  for (const dir of dirs) {
    let entries;
    try { entries = await graphFiles(dir); }
    catch (e) { parts.push(`${dir}\0!${e.code || "ERR"}`); continue; }
    const files = entries.json.concat(entries.noodle);
    parts.push(`${dir}\0${files.length}`);
    for (const f of files) {
      try {
        const s = await stat(join(dir, f));
        parts.push(`${f}\0${s.size}\0${s.mtimeMs}`);
      } catch { parts.push(`${f}\0gone`); }
    }
  }
  return parts.join("\n");
}

/**
 * Poll the graph folders and call `onChange` when their signature changes.
 * `check()` runs one comparison now (tools/list awaits it, so a client that
 * lists again sees a just-saved workflow at once); overlapping checks share one
 * pass. The timer is unref'd: stdin keeps a stdio server alive, not this.
 */
export function watchGraphDirs({ dirs, initial, onChange, intervalMs = 2000, log = () => {} }) {
  let last = initial;
  let running = null;
  const check = () => {
    if (running) return running;
    running = (async () => {
      try {
        const now = await graphDirsSignature(dirs);
        if (now === last) return false;
        last = now;
        await onChange();
        return true;
      } catch (e) {
        log(`could not reload the --graphs folders: ${(e && e.message) || e}`);
        return false;
      } finally {
        running = null;
      }
    })();
    return running;
  };
  const timer = setInterval(() => { check(); }, intervalMs);
  timer.unref?.();
  return { check, stop: () => clearInterval(timer) };
}

/**
 * Whether files can be written in `dir`: the folder itself when it exists,
 * else the nearest folder above it that exists (the save makes the rest).
 * Nothing is created. Resolves to null when writable, else the error code.
 */
export async function outDirProblem(dir) {
  let at = resolve(dir);
  for (;;) {
    try {
      const s = await stat(at);
      if (!s.isDirectory()) return "ENOTDIR";
      await access(at, constants.W_OK);
      return null;
    } catch (e) {
      if (e.code !== "ENOENT") return e.code || "ERR";
      const up = dirname(at);
      if (up === at) return "ENOENT";
      at = up;
    }
  }
}

/**
 * The output folder for a stdio server. The default ./nanoodle-out is relative
 * to whatever working directory the MCP client launched the server in, which
 * can be one nobody may write (Claude Desktop starts servers in "/"). A run
 * there paid the provider and then lost its image when the save failed. So
 * when no --out was given and the working directory cannot take the folder,
 * the outputs go to ~/nanoodle-out instead. An --out the person chose is kept
 * as it is, and its problem reported.
 * @returns {Promise<{ dir: string, problem: string|null, fellBack: boolean }>}
 */
export async function chooseStdioOutDir({ outFlag, cwdDefault, home = homedir() }) {
  const wanted = resolve(outFlag ?? cwdDefault);
  const problem = await outDirProblem(wanted);
  if (!problem || outFlag != null) return { dir: wanted, problem, fellBack: false };
  const fallback = join(home, "nanoodle-out");
  if (!(await outDirProblem(fallback))) return { dir: fallback, problem: null, fellBack: true, wanted, wantedProblem: problem };
  return { dir: wanted, problem, fellBack: false };
}
