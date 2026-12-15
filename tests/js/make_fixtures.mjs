// Writes tests/fixtures/page.png and page.jpg used by the Python tests.
import { writeFileSync } from "node:fs";
import { renderImages, scribble } from "./render.mjs";

const out = new URL("../fixtures/", import.meta.url);
const imgs = renderImages({ strokes: scribble(7) }, "lined");
writeFileSync(new URL("page.png", out), Buffer.from(imgs.png.split(",")[1], "base64"));
writeFileSync(new URL("page.jpg", out), Buffer.from(imgs.jpg.split(",")[1], "base64"));
writeFileSync(new URL("strokes.json", out), JSON.stringify(scribble(7)));
console.log("fixtures written");
