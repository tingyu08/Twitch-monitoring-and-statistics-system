// Compiles CSS with the real @tailwindcss/postcss plugin and prints the result.
// Must run in its own Node process: the plugin depends on ESM-only packages,
// which Jest cannot require() on the Node version CI uses.
// Usage: node compile-tailwind-css.mjs <path the CSS came from> < input.css
import { text } from "node:stream/consumers";

import tailwindcss from "@tailwindcss/postcss";
import postcss from "postcss";

const source = await text(process.stdin);
const result = await postcss([tailwindcss()]).process(source, { from: process.argv[2] });
process.stdout.write(result.css);
