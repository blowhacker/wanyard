const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "src", "wanyard", "static");
const read = name => fs.readFileSync(path.join(root, name), "utf8");

test("each full page identifies its active destination in shared navigation", () => {
  const navigation = read("navigation.js");
  const pages = fs.readdirSync(root).filter(name => name.endsWith(".html"));
  for (const file of pages) {
    const html = read(file);
    const page = file === "video2.html" ? "viewer" : path.basename(file, ".html");
    assert.ok(html.includes('<wanyard-nav page="' + page + '">'), file);
    assert.ok(html.includes('src="/navigation.js'), file);
    assert.ok(html.includes('href="/navigation.css'), file);
    assert.ok(navigation.includes("['" + page + "',"), page);
    assert.match(html, /<title>[^<]+ — Wanyard<\/title>/);
  }
});

test("Timelapse is the single destination for playback and export", () => {
  const nav = read("navigation.js");
  assert.equal(nav.match(/'\/timelapse'/g)?.length, 1);
  assert.ok(!nav.includes("'/archive'"));
  const player = read("timelapse.html");
  for (const id of ["filmstrip", "timeline-window", "play", "export", "duration", "height", "download"]) {
    assert.ok(player.includes('id="' + id + '"'), id);
  }
  assert.ok(read("settings.js").includes("/timelapse?camera="));
});
