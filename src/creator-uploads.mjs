// Only the private recipe's public schema can designate a file input. A
// creator's text label, hint or default is never interpreted as a file.
const MiB = 1024 * 1024;
const formats = {
  image: ["Image", "png jpg jpeg gif webp avif heic heif", "3 MiB", 3 * MiB],
  audio: ["Audio", "mp3 wav ogg flac m4a aac", "16 MiB", 16 * MiB],
  video: ["Video", "mp4 webm mov mkv", "16 MiB", 16 * MiB],
  model3d: ["3D model", "glb", "Self-contained GLB v2 up to 16 MiB", 16 * MiB],
  document: ["Document", "txt md markdown csv", "UTF-8 TXT, Markdown or CSV up to 64 KiB", 64 * 1024],
};
const documentTypes = { txt: "text/plain", csv: "text/csv", md: "text/markdown", markdown: "text/markdown" };
export function creatorUploadKind(field) {
  const kind = field?.["x-nanoodle-kind"];
  return Object.hasOwn(formats, kind) ? kind : null;
}

export function addCreatorUpload(parent, key, kind, required, index) {
  const [name, extensions, hint] = formats[kind];
  const group = document.createElement("fieldset"), legend = document.createElement("legend");
  group.className = "creator-file";
  legend.textContent = `${key.replace(/_/g, " ")} · ${name} (${required ? "required" : "optional"})`;
  const help = document.createElement("p");
  help.className = "form-help";
  help.textContent = hint + (kind === "document" || kind === "model3d" ? "." : ". " + extensions.toUpperCase().split(" ").join(", ") + ".");
  const file = document.createElement("input"), fileLabel = document.createElement("label");
  file.id = fileLabel.htmlFor = "creator-file-" + index;
  fileLabel.className = "sr-only"; fileLabel.textContent = "Choose file for " + key.replace(/_/g, " ");
  file.type = "file"; file.autocomplete = "off";
  file.accept = extensions.split(" ").map(ext => "." + ext).join(",");
  const source = document.createElement("textarea"), label = document.createElement("label");
  source.id = label.htmlFor = "creator-source-" + index;
  label.textContent = kind === "document" ? "Or paste a base64 data URL" : "Or paste a public HTTPS link or base64 data URL";
  source.rows = 1; source.autocomplete = "off"; source.spellcheck = false; source.autocapitalize = "off";
  source.placeholder = kind === "document" ? "data:text/plain;base64,…" : "https://…";
  file.addEventListener("change", () => { if (file.files.length) source.value = ""; });
  source.addEventListener("input", () => { if (source.value.trim()) file.value = ""; });
  group.append(legend, help, fileLabel, file, label, source); parent.append(group);
  return { key, kind, required, file, source };
}

function readFile(file, type) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new Error("Could not read the selected file. Choose it again."));
    reader.onload = () => resolve(reader.result);
    // Blob.slice normalizes MIME types, including blank or inconsistent
    // browser mappings for GLB, Markdown and CSV. Never include the filename.
    reader.readAsDataURL(file.slice(0, file.size, type));
  });
}

/** Snapshot all fields before reading a file. No URL is opened in the browser.
 * The host checks the actual file contents and destination at execution. */
export async function creatorUploadValues(controls) {
  let bytes = 0;
  const entries = controls.map(({ key, kind, required, file: picker, source }) => {
    const file = picker.files[0], raw = source.value.trim(), [, extensions, hint, max] = formats[kind];
    if (file && raw) throw new Error(`Choose a file or paste one value for ${key}.`);
    if (!file && !raw) {
      if (required) throw new Error(`Supply a file for ${key}.`);
      return null;
    }
    if (file) {
      const ext = file.name.split(".").at(-1).toLowerCase();
      if (!extensions.split(" ").includes(ext)) throw new Error(`Choose a supported file type for ${key}.`);
      const type = kind === "document" ? documentTypes[ext] : kind === "model3d" ? "model/gltf-binary" : file.type || "application/octet-stream";
      if (!file.size || file.size > max) throw new Error(`Check the file size for ${key}. ${hint}.`);
      bytes += file.size;
      return { key, file, type };
    }
    if (kind !== "document" && raw.length <= 2048 && /^https:\/\/[a-z\d.-]+(?::443)?(?:\/[a-z\d._~/-]*)?$/i.test(raw)) return { key, raw };
    const header = /^data:([a-z\d.+-]+\/[a-z\d.+-]+)(?:;name=[^;,\s]*)?;base64,/i.exec(raw.slice(0, 1025));
    if (!header || (kind === "document" && !Object.values(documentTypes).includes(header[1].toLowerCase())))
      throw new Error(`Use a typed base64 data URL${kind === "document" ? "" : " or a public HTTPS link without credentials, query or fragment"} for ${key}.`);
    const size = (raw.length - header[0].length) * 3 / 4 - (raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0);
    if (!Number.isInteger(size) || size <= 0 || size > max) throw new Error(`Check the base64 data and size for ${key}. ${hint}.`);
    bytes += size;
    return { key, raw };
  }).filter(Boolean);
  if (bytes > 20 * MiB) throw new Error("Use up to 20 MiB of uploads in total.");
  return Object.fromEntries(await Promise.all(entries.map(async ({ key, raw, file, type }) => [key, raw ?? await readFile(file, type)])));
}
