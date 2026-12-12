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
