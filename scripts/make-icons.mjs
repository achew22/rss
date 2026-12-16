// Renders backend/public/icons/icon.svg to the PNG sizes the web app manifest
// and iOS need. Run with `npm run icons` after changing the SVG.
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const dir = new URL("../backend/public/icons/", import.meta.url);
const svg = await readFile(new URL("icon.svg", dir), "utf8");
// Maskable and iOS icons are cropped by the system, so they get square corners.
const square = svg.replace(' rx="96"', "");
const targets = [
  ["icon-192.png", 192, svg],
  ["icon-512.png", 512, svg],
  ["maskable-512.png", 512, square],
  ["apple-touch-icon.png", 180, square],
];

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
for (const [name, size, source] of targets) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<style>html,body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
  await page.screenshot({ path: new URL(name, dir).pathname, omitBackground: true });
  await page.close();
  console.log(`wrote ${name}`);
}
await browser.close();
