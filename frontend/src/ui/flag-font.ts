/*!
 * Country flags: Twemoji, Copyright © Twitter, Inc. and other contributors, CC BY 4.0
 * (https://creativecommons.org/licenses/by/4.0/), as the font from country-flag-emoji-polyfill,
 * Copyright © 2022 TalkJS, MIT License. In full: frontend/licenses/flag-font.txt
 */

/** Text styles name this family first. Without the rule below it does not exist and changes nothing. */
const family = "Sproyt Flags";
const address = "/assets/fonts/flags-v1.woff2";
// The parts flags are written with, so the font never takes over ordinary text.
const range = "U+1F1E6-1F1FF, U+1F3F4, U+E0062-E007F";

/** Windows has no country flags, so Chrome and Edge show letters there. A drawn Norwegian flag is mostly red. */
export function drawsFlags(): boolean {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return false;
  context.font = "24px sans-serif";
  context.textBaseline = "top";
  context.fillText("🇳🇴", 0, 4);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let red = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3]! > 128 && data[index]! > 150 && data[index + 1]! < 90 && data[index + 2]! < 110) red++;
  }
  return red > 40;
}

/** The browser fetches the font the first time it has a flag to show. */
export function flagFontRule(): string {
  return drawsFlags() ? "" : `@font-face { font-family: "${family}"; src: url("${address}") format("woff2"); unicode-range: ${range}; font-display: swap; }`;
}
