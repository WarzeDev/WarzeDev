// Generates README.md and everything in assets/ from the projects API.
// Run with: bun main.js

import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import opentype from "opentype.js";
import sharp from "sharp";

const ROOT = dirname(fileURLToPath(import.meta.url));
const API = (process.env.PROJECTS_API || "https://projects.warze.dev").replace(/\/+$/, "");
const SITE = "https://warze.dev";
const OUT = resolve(process.env.OUTPUT_FILE || resolve(ROOT, "README.md"));
const ASSET_DIR = resolve(dirname(OUT), "assets");

const FETCH_TIMEOUT_MS = 20000;
const HARD_TIMEOUT_MS = 5 * 60 * 1000;

// Shown at the very top, in this order. `icon` is a file in icons/.
const SOCIALS = [
  { label: "GitHub", url: "https://github.com/WarzeDev", icon: "github" },
  { label: "Discord", url: "https://discord.gg/jtcqgvkZY7", icon: "discord" },
  { label: "Ko-fi", url: "https://ko-fi.com/warze", icon: "kofi" },
  { label: "YouTube", url: "https://youtube.com/@warzedev", icon: "youtube" },
  { label: "Twitter/X", url: "https://x.com/WarzeDev", icon: "twitter" },
  { label: "Twitch", url: "https://twitch.tv/warzedev", icon: "twitch" },
  { label: "Reddit", url: "https://reddit.com/user/WarzeDev", icon: "reddit" },
];

// `filter` is the matching tab on the website (warze.dev/#type=...).
// Featured projects are left out of their normal section.
const SECTIONS = [
  { title: "Featured", filter: "featured", icon: "type-featured" },
  { title: "Games", filter: "game", icon: "type-game" },
  { title: "Websites", filter: "website", icon: "type-website" },
  { title: "Discord bots", filter: "discord_bot", icon: "discord" },
  { title: "Mods", filter: "mod", icon: "type-mod" },
  { title: "Models", filter: "model", icon: "type-model" },
];

const TYPES = {
  game: { label: "Game", icon: "type-game", verb: "Play" },
  website: { label: "Website", icon: "type-website", verb: "Visit" },
  discord_bot: { label: "Discord bot", icon: "discord", verb: "Try out" },
  mod: { label: "Mod", icon: "type-mod", verb: "Get" },
  model: { label: "Model", icon: "type-model", verb: "View" },
};
const DEFAULT_TYPE = { label: "Project", icon: "type-website", verb: "Open" };

// Colors for the transparent images, one set per GitHub theme.
const THEMES = {
  dark: { text: "#ffffff", soft: "#a8a8a8", red: "#ff3b3b" },
  light: { text: "#1f2328", soft: "#59636e", red: "#e5202b" },
};

const DEFAULT_ACCENT = "#ff3b3b";

// Card layout in CSS pixels, as displayed in the README.
const CARD = { width: 274, height: 342, media: 154, pad: 16, radius: 14 };
const CARD_SCALE = 2; // rendered at 2x so cards stay sharp on high-DPI screens

// The language shown on a card is the highest one here; unknown ones count as 40.
const LANG_PRIORITY = {
  TypeScript: 100, JavaScript: 95, Java: 90, Python: 90, Lua: 90, Vue: 85, React: 80,
  "Discord.js": 80, "THREE.js": 78, PixiJS: 78, TailwindCSS: 70, SQLite: 68, SQL: 65,
  HTML: 60, CSS: 55, JSON: 20, AI: 15, Ollama: 10,
};

// ---------- text ----------
// Text is drawn as vector outlines, so it looks the same on every machine
// no matter which fonts are installed.

async function loadFont(family, weight) {
  const file = resolve(ROOT, `node_modules/@fontsource/${family}/files/${family}-latin-${weight}-normal.woff`);
  const { buffer, byteOffset, byteLength } = await readFile(file);
  return opentype.parse(buffer.slice(byteOffset, byteOffset + byteLength));
}

const FONTS = {
  regular: await loadFont("geist", 400),
  medium: await loadFont("geist", 500),
  semibold: await loadFont("geist", 600),
  mono: await loadFont("geist-mono", 400),
};

/** Lays out one line; returns its width and outlines. `tracking` is in em. */
function layout(text, { font, size, tracking = 0 }, x = 0, y = 0) {
  const scale = size / font.unitsPerEm;
  let path = "";
  let pen = x;
  let previous = null;

  for (const char of text) {
    const glyph = font.charToGlyph(char);
    if (glyph.index === 0) continue; // not in the font (emoji and such)
    if (previous) pen += font.getKerningValue(previous, glyph) * scale + tracking * size;
    path += glyph.getPath(pen, y, size).toPathData(2);
    pen += glyph.advanceWidth * scale;
    previous = glyph;
  }

  return { width: pen - x, path };
}

const textWidth = (text, style) => layout(text, style).width;

const drawText = (text, style, x, y, fill) =>
  `<path d="${layout(text, style, x, y).path}" fill="${fill}"/>`;

/** Shortens `text` until it fits, ending it with "...". */
function fit(text, style, maxWidth, force = false) {
  if (!force && textWidth(text, style) <= maxWidth) return text;
  let cut = text;
  while (cut && textWidth(`${cut}...`, style) > maxWidth) cut = cut.slice(0, -1);
  return `${cut.replace(/[\s.,;:!?-]+$/, "")}...`;
}

function wrap(text, style, maxWidth, maxLines) {
  const lines = [];
  let line = "";

  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, style) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);

  if (lines.length > maxLines) {
    lines.length = maxLines;
    let last = lines[maxLines - 1];
    // Drop whole words, so the text never ends in the middle of one.
    while (last.includes(" ") && textWidth(`${last}...`, style) > maxWidth) last = last.replace(/ \S*$/, "");
    lines[maxLines - 1] = fit(last, style, maxWidth, true);
  }
  return lines.map((l) => fit(l, style, maxWidth));
}

// ---------- helpers ----------

const esc = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function safeUrl(url, base) {
  try {
    const parsed = new URL(url, base);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

const slugify = (value) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50) || "project";

/** First paragraph of a description, without markdown. */
const summary = (description) =>
  String(description ?? "")
    .trim()
    .split(/\r?\n\s*\r?\n/)[0]
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+|^[-*]\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

const primaryLanguage = (languages = []) =>
  [...languages].sort((a, b) => (LANG_PRIORITY[b] ?? 40) - (LANG_PRIORITY[a] ?? 40))[0] ?? null;

const fetchWithTimeout = (url) => fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

async function fetchProjects() {
  const projects = [];
  let total = Infinity;

  while (projects.length < total) {
    const response = await fetchWithTimeout(
      `${API}/api/projects?sort=created&order=desc&limit=100&offset=${projects.length}`
    );
    if (!response.ok) throw new Error(`API error ${response.status}`);

    const { data, meta } = await response.json();
    if (!data?.length) break;
    projects.push(...data);
    total = meta?.total ?? projects.length;
  }

  return projects;
}

/** Downloads an uploaded image; null when the project has none. */
async function downloadImage(path) {
  const url = path && safeUrl(path, `${API}/`);
  if (!url) return null;

  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetchWithTimeout(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 3) throw new Error(`Failed to download ${url}: ${error.message}`);
      await new Promise((done) => setTimeout(done, 1000 * attempt));
    }
  }
}

async function embed(image, width, height, fitMode) {
  const png = await sharp(image)
    .rotate()
    .resize(width * CARD_SCALE, height * CARD_SCALE, { fit: fitMode, background: "#0000" })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

// ---------- icons ----------

const iconCache = new Map();

/** Draws icons/<name>.svg in one color, fitted into a square. */
async function drawIcon(name, x, y, size, color) {
  if (!iconCache.has(name)) {
    iconCache.set(name, await readFile(resolve(ROOT, "icons", `${name}.svg`), "utf8"));
  }
  const [, attributes, body] = iconCache.get(name).match(/<svg([^>]*)>([\s\S]*)<\/svg>/);
  const viewBox = attributes.match(/viewBox="([^"]+)"/)[1];
  const outlined = /fill="none"/.test(attributes);
  const paint = outlined
    ? `fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round"`
    : `fill="${color}"`;

  return `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="${viewBox}" ${paint}>${
    body.replace(/currentColor|#000\b/g, color).trim()
  }</svg>`;
}

/** The website's "open" arrow, pointing up and to the right. */
const drawArrow = (x, y, size, color) =>
  `<path d="M${x} ${y + size}L${x + size} ${y}M${x + size * 0.2} ${y}H${x + size}V${y + size * 0.8}"
    fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`;

// ---------- colors ----------

const toRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;

/** Black or white, whichever stays readable on top of `hex`. */
function inkOn(hex) {
  const [r, g, b] = toRgb(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.55 ? "#000000" : "#ffffff";
}

/** The most prominent hue of an image at full brightness, or null if it is mostly grey. */
async function dominantColor(image) {
  const pixels = await sharp(image).resize(32, 32, { fit: "fill" }).removeAlpha().toColorspace("srgb").raw().toBuffer();
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, rgb: [0, 0, 0] }));

  for (let i = 0; i < pixels.length; i += 3) {
    const rgb = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const [r, g, b] = rgb;
    const max = Math.max(...rgb);
    const delta = max - Math.min(...rgb);
    const saturation = max ? delta / max : 0;
    const value = max / 255;
    if (value < 0.14 || saturation < 0.18) continue;

    const sector = max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
    const bin = bins[Math.floor(sector * 4) % 24];
    const weight = saturation * value;
    bin.weight += weight;
    rgb.forEach((v, c) => (bin.rgb[c] += v * weight));
  }

  if (bins.reduce((sum, bin) => sum + bin.weight, 0) < 1.5) return null;
  const { rgb } = bins.reduce((best, bin) => (bin.weight > best.weight ? bin : best));
  return toHex(rgb.map((v) => (v * 255) / Math.max(...rgb)));
}

/** The API's `color`; without one, the thumbnail's main color, like on the website. */
const accentColor = async (project, thumbnail) =>
  project.color ?? (await dominantColor(thumbnail)) ?? DEFAULT_ACCENT;

// ---------- cards ----------

async function renderCard(project, thumbnail, icon, accent) {
  const { width: W, height: H, media: M, pad: P, radius: R } = CARD;
  const inner = W - P * 2;
  const type = TYPES[project.type] ?? DEFAULT_TYPE;

  const titleStyle = { font: FONTS.semibold, size: 17, tracking: -0.02 };
  const labelStyle = { font: FONTS.mono, size: 10.5, tracking: 0.04 };
  const textStyle = { font: FONTS.regular, size: 13 };
  const buttonStyle = { font: FONTS.medium, size: 13 };

  const titleX = icon ? P + 36 : P;
  const title = fit(project.title || "Untitled project", titleStyle, W - P - titleX);
  const description = wrap(summary(project.description), textStyle, inner, 3);
  const language = primaryLanguage(project.languages);

  const buttonY = H - P - 30;
  const verbWidth = textWidth(type.verb, buttonStyle);
  const buttonWidth = verbWidth + 40;
  const ink = inkOn(accent);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <clipPath id="card"><rect width="${W}" height="${H}" rx="${R}"/></clipPath>
    <radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="${P + 30}" cy="${H}" r="250">
      <stop offset="0" stop-color="${accent}" stop-opacity="0.26"/>
      <stop offset="0.5" stop-color="${accent}" stop-opacity="0.09"/>
      <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <g clip-path="url(#card)">
    <rect width="${W}" height="${H}" fill="#0a0a0a"/>
    <rect y="${M}" width="${W}" height="${H - M}" fill="url(#glow)"/>
    <image href="${await embed(thumbnail, W, M, "cover")}" width="${W}" height="${M}"/>
    <rect y="${M}" width="${W}" height="1.5" fill="${accent}"/>
  </g>
  <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="${R - 0.5}"
    fill="none" stroke="${accent}" stroke-opacity="0.4"/>

  ${icon ? `<image href="${await embed(icon, 26, 26, "contain")}" x="${P}" y="${M + 15}" width="26" height="26"/>` : ""}
  ${drawText(title, titleStyle, titleX, M + 34, "#ffffff")}

  ${await drawIcon(type.icon, P, M + 51, 13, accent)}
  ${drawText(type.label.toUpperCase(), labelStyle, P + 19, M + 61.5, "#a8a8a8")}

  ${description.map((line, i) => drawText(line, textStyle, P, M + 85 + i * 19, "#b4b4b4")).join("\n  ")}

  <rect x="${P}" y="${buttonY}" width="${buttonWidth}" height="30" rx="15" fill="${accent}"/>
  ${drawText(type.verb, buttonStyle, P + 13, buttonY + 19.5, ink)}
  ${drawArrow(P + 13 + verbWidth + 7, buttonY + 11.5, 7, ink)}
  ${language ? drawText(language, labelStyle, W - P - textWidth(language, labelStyle), buttonY + 18.5, "#a8a8a8") : ""}
</svg>`;

  return sharp(Buffer.from(svg), { density: 72 * CARD_SCALE }).webp({ quality: 88 }).toBuffer();
}

// ---------- transparent images (social icons and section titles) ----------

const written = new Set();

async function writeAsset(name, content) {
  await writeFile(resolve(ASSET_DIR, name), content);
  written.add(name);
}

/** Writes one SVG per theme and returns a <picture> that follows GitHub's theme. */
async function themedPicture(name, alt, render) {
  let size;
  for (const [theme, colors] of Object.entries(THEMES)) {
    const { width, height, body } = await render(colors);
    size = { width: Math.ceil(width), height };
    await writeAsset(
      `${name}-${theme}.svg`,
      `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${height}" viewBox="0 0 ${size.width} ${height}">${body}</svg>\n`
    );
  }
  return (
    `<picture><source media="(prefers-color-scheme: dark)" srcset="assets/${name}-dark.svg">` +
    `<img src="assets/${name}-light.svg" width="${size.width}" height="${size.height}" alt="${esc(alt)}"></picture>`
  );
}

async function renderSocials() {
  const links = [];
  for (const { label, url, icon } of SOCIALS) {
    // The empty space on the right is part of the image, so the icons are evenly spaced.
    const picture = await themedPicture(`social-${icon}`, label, async ({ soft }) => ({
      width: 42,
      height: 28,
      body: await drawIcon(icon, 0, 0, 28, soft),
    }));
    links.push(`<a href="${esc(url)}" title="${esc(label)}">${picture}</a>`);
  }
  return `<p>\n${links.join("\n")}\n</p>`;
}

async function renderTitle({ title, filter, icon }) {
  const titleStyle = { font: FONTS.semibold, size: 28, tracking: -0.035 };
  const linkStyle = { font: FONTS.regular, size: 15 };
  const linkText = "warze.dev";

  const picture = await themedPicture(`title-${slugify(title)}`, title, async ({ text, soft, red }) => {
    const linkX = 34 + textWidth(title, titleStyle) + 14;
    const arrowX = linkX + textWidth(linkText, linkStyle) + 6;
    return {
      width: arrowX + 10,
      height: 40,
      body: [
        await drawIcon(icon, 0, 8, 24, red),
        drawText(title, titleStyle, 34, 30, text),
        drawText(linkText, linkStyle, linkX, 30, soft),
        drawArrow(arrowX, 21, 8, soft),
      ].join(""),
    };
  });

  const url = `${SITE}/#type=${filter}`;
  return `<h3><a href="${url}" title="See all on warze.dev">${picture}</a></h3>`;
}

// ---------- README ----------

async function renderProject(project) {
  const thumbnail = await downloadImage(project.thumbnail);
  if (!thumbnail) {
    console.log(`Skipped ${project.title}: no thumbnail`);
    return null;
  }

  const icon = await downloadImage(project.icon);
  const accent = await accentColor(project, thumbnail);
  const file = `card-${slugify(project.title)}-${project.id}.webp`;
  await writeAsset(file, await renderCard(project, thumbnail, icon, accent));
  console.log(`${project.title}: ${accent}${project.color ? "" : " (from thumbnail)"}`);

  const alt = `${project.title} - ${summary(project.description)}`;
  const image = `<img src="assets/${file}" width="${CARD.width}" alt="${esc(alt)}">`;
  const link = safeUrl(project.link) ?? safeUrl(project.github_link);
  return link ? `<a href="${esc(link)}">${image}</a>` : image;
}

async function main() {
  setTimeout(() => {
    console.error(`Aborting: took longer than ${HARD_TIMEOUT_MS / 1000}s.`);
    process.exit(2);
  }, HARD_TIMEOUT_MS).unref();

  await mkdir(ASSET_DIR, { recursive: true });
  const projects = await fetchProjects();
  const parts = [await renderSocials()];

  for (const section of SECTIONS) {
    const cards = [];
    for (const project of projects) {
      const filter = project.featured ? "featured" : project.type;
      if (filter !== section.filter) continue;
      const card = await renderProject(project);
      if (card) cards.push(card);
    }
    if (cards.length) parts.push(await renderTitle(section), cards.join("\n"));
  }

  await writeFile(OUT, `${parts.join("\n\n")}\n`);

  // Remove images from earlier runs. Done last, so a failed run leaves the old README intact.
  for (const file of await readdir(ASSET_DIR)) {
    if (/^(card|title|social|project-card|section)-.*\.(svg|png|webp)$/.test(file) && !written.has(file)) {
      await unlink(resolve(ASSET_DIR, file));
    }
  }

  console.log(`README updated: ${OUT}`);
}

await main();
