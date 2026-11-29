// Usage: factory-screenshot URL OUT.png
// Takes a full-page screenshot inside the sandbox (OpenSandbox has no screenshot call).
const { chromium } = require("playwright");
(async () => {
  const [url, out] = process.argv.slice(2);
  if (!url || !out) {
    console.error("usage: factory-screenshot URL OUT.png");
    process.exit(2);
  }
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  for (let i = 0; i < 30; i++) {
    try {
      await page.goto(url, { waitUntil: "networkidle", timeout: 5000 });
      break;
    } catch (e) {
      if (i === 29) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await page.screenshot({ path: out, fullPage: true });
  await browser.close();
  console.log(`saved ${out}`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
