#!/usr/bin/env node
// Copies browser libraries from node_modules into backend/public/js/vendor.
// The copies are committed so that deploying needs no build step. Re-run
// after upgrading a library: npm run vendor
import { readFileSync, writeFileSync } from "node:fs";

const version = JSON.parse(readFileSync("node_modules/dompurify/package.json", "utf8")).version;
const source = readFileSync("node_modules/dompurify/dist/purify.es.mjs", "utf8").replace(/\n\/\/# sourceMappingURL=.*\n?$/, "\n");
writeFileSync("backend/public/js/vendor/purify.es.mjs", source);
console.log(`vendored dompurify ${version}`);
