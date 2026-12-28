/**
 * A hosted Vision step submits a picture to chat. Inpaint sends one source
 * image and a mask in a single image request. Keep their quoted limits in
 * the same units that the SDK sends and the request guard checks.
 */
const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [{ imageSettings }, { picturesAsked }, { ownMask }, { isAirModel }, { isAutomatic }] =
  await Promise.all(["model-settings", "picture-sets", "own-mask", "air", "source-shape"].map(sdk));

const number = value => typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
const positiveWhole = value => Number.isSafeInteger(value) && value > 0;
const rate = value => Number.isFinite(number(value)) && number(value) >= 0;
const usd = pricing => pricing?.currency == null || pricing.currency === "USD";
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** The model picker and the quote agree about picture capability and known limits. */
export function supportsVision(entry) {
  const p = entry?.pricing;
  return entry?.capabilities?.vision === true && positiveWhole(number(entry.context_length)) &&
    (entry.max_output_tokens == null || positiveWhole(number(entry.max_output_tokens))) &&
    usd(p) && (p?.unit == null || p.unit === "per_million_tokens") &&
    rate(p?.prompt) && rate(p?.completion) && rate(p.request ?? 0) &&
    (number(p.prompt) > 0 || number(p.completion) > 0 || number(p.request) > 0);
}

export function visionPrice(node, entry, chatUsd) {
  if (!supportsVision(entry)) {
    return { reason: "Vision requires a chat model that accepts pictures and lists a context length and USD token prices",
      fix: "choose a vision model with a priced input and output in noodle_guide" };
  }
  // The number of picture tokens depends on the model. Its entire context
  // bounds the question, framing and picture together, even for a wired q.
  const inputTokens = number(entry.context_length), limit = number(node.fields?.maxTokens);
  if (!positiveWhole(limit) || limit > inputTokens ||
      (entry.max_output_tokens != null && limit > number(entry.max_output_tokens))) {
    return { reason: "Vision needs a positive whole output limit within the model's maximum", fix: "lower fields.maxTokens or leave it blank" };
  }
  const cost = chatUsd(entry.pricing, inputTokens, limit);
  if (!(Number.isFinite(cost) && cost > 0)) return { reason: "the Vision request has no positive catalog price" };
  return {
    usd: cost, variable: true,
    basis: `one picture and question, up to ${inputTokens} input and ${limit} output tokens`,
    request: { type: "vision", endpoint: "chat", measure: "tokens", limit, inputTokens, images: 1 },
  };
}

// A reference fee applies per output. The SDK counts one source picture
// and sends the mask separately (estimate.mjs imageRefCount).
const TERMS = new Set(["currency", "per_image", "per_image_with_references", "per_image_with_references_by_resolution",
  "extra_reference_image_per_output", "extra_reference_image_per_output_by_resolution", "included_reference_images"]);

function perPicture(pricing, sizes, model) {
  // Ideogram's layer decomposition has a separate rate. It requires an
  // explicit mode in modelOpts, which an Inpaint request cannot select.
  if (!usd(pricing) || Object.keys(pricing).some(key => !TERMS.has(key) && !(key === "layerize" && model === "ideogram/v4.6"))) return null;
  const per = pricing.per_image;
  const listed = object(per) ? Object.values(per) : [per];
  if (!listed.length || !listed.every(v => rate(v) && number(v) > 0)) return null;
  const prices = listed.map(number);
  const flat = Math.min(...prices) === Math.max(...prices);
  // A named mask keeps the dimensions of its source. A model with tiers
  // can charge more than its default even though the SDK writes "auto".
  const possible = flat || sizes.some(isAutomatic) ? prices
    : sizes.map(size => Object.hasOwn(per, size) ? number(per[size]) : NaN);
  if (!possible.every(rate)) return null;
  const included = number(pricing.included_reference_images ?? 0);
  if (!(Number.isSafeInteger(included) && included >= 0)) return null;
  const fees = [];
  for (const key of ["per_image_with_references", "extra_reference_image_per_output"]) {
    const bySize = pricing[key + "_by_resolution"] ?? {};
    if (!object(bySize)) return null;
    const values = [pricing[key] ?? 0, ...Object.values(bySize)];
    if (!values.every(rate)) return null;
    fees.push(Math.max(...values.map(number)));
  }
  const unit = Math.max(...possible, fees[0]) + (included ? 0 : fees[1]);
  return { unit, variable: Math.min(...possible) !== Math.max(...possible) };
}

const set = v => v != null && String(v).trim() !== "";
const hasOptions = v => object(v) ? Object.keys(v).length > 0 : set(v);

export function inpaintPrice(node, entry) {
  const model = entry?.id, fields = node.fields ?? {};
  // These SDK models use mask_url instead of maskDataUrl and are not
  // flagged by the catalog's general inpainting capability.
  const named = ownMask(model);
  if (!named && entry?.capabilities?.inpainting !== true) {
    return { reason: "this image model does not list support for an inpainting mask", fix: "choose an Inpaint model in noodle_guide" };
  }
  if (hasOptions(fields.modelOpts) || isAirModel(node) || set(fields.loraUrl) ||
      (Array.isArray(fields.loras) && fields.loras.some(r => set(r?.url)))) {
    return { reason: "Inpaint cannot price custom model options, AIR models or LoRAs", fix: "remove the custom options and adapters" };
  }
  const limit = picturesAsked(node, entry);
  if (!positiveWhole(limit)) return { reason: "the catalog lists no usable number of output images" };
  const { send, open } = imageSettings(node, entry);
  const sizes = open?.key === "size" ? open.values : [send.size];
  if (!sizes.length || !sizes.every(value => typeof value === "string" && value.trim())) return { reason: "the image size is unknown" };
  const price = perPicture(entry.pricing ?? {}, sizes, model);
  if (!price || !Number.isFinite(price.unit * limit)) {
    return { reason: "the catalog does not bound the cost of repainting this image at the requested size",
      fix: "choose an Inpaint model with per-image prices for the available sizes" };
  }
  return {
    usd: price.unit * limit, variable: price.variable,
    basis: `${limit} masked image${limit === 1 ? "" : "s"} at ${sizes.length === 1 ? sizes[0] : "the highest source-matched size price"}`,
    request: { type: "inpaint", endpoint: "image", measure: "images", limit,
      maskField: named ? "mask_url" : "maskDataUrl", ...(sizes.length === 1 ? { size: sizes[0] } : { sizes }) },
  };
}

export function supportsInpainting(entry) {
  return !!entry?.id && !inpaintPrice({ type: "inpaint", fields: { model: entry.id } }, entry).reason;
}
