// Both --graphs startup and the stdio watcher must see the same files.
import { readdir } from "node:fs/promises";

export async function graphFiles(dir) {
  const json = [], noodle = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = entry.name, name = file.toLowerCase();
    if (name.endsWith(".json")) json.push(file);
    // New downloads must be visible regular files directly in this folder.
    else if (name.endsWith(".noodle") && !name.startsWith(".") && entry.isFile()) noodle.push(file);
  }
  return { json: json.sort(), noodle: noodle.sort() };
}
