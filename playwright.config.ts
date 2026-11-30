// Browser tests: npm run test:e2e (functional, accessibility, layout and visual checks on desktop, phone and tablet).
// Visual baselines live in e2e/__screenshots__; after an intended visual change: npm run test:e2e -- --update-snapshots.
import { defineConfig, devices } from "@playwright/test";

const webkit = !!process.env.PW_WEBKIT;   // CI installs WebKit; this container only has Chromium
const onChromium = (d: (typeof devices)[string]) => ({ ...d, browserName: "chromium" as const, defaultBrowserType: "chromium" as const });

export default defineConfig({
  testDir: "e2e",
  testMatch: /.*\.e2e\.ts$/,   // not *.test.ts / *.spec.ts, which belong to vitest
  snapshotPathTemplate: "e2e/__screenshots__/{projectName}/{arg}{ext}",
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : [["list"]],
  timeout: 30_000,
  // Screenshots are compared only where they're taken (GitHub's runners): fonts render differently elsewhere.
  grepInvert: process.env.CI || process.env.PW_VISUAL ? undefined : /@visual/,
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: "disabled", caret: "hide" } },
  use: { trace: "off", screenshot: "only-on-failure", locale: "en-GB", timezoneId: "Europe/Oslo",
         launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {} },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } } },
    { name: "phone", use: onChromium(devices["iPhone 15 Pro"]) },
    { name: "android", use: devices["Pixel 7"] },
    { name: "tablet", use: onChromium(devices["iPad Mini"]) },
    ...(webkit ? [{ name: "iphone-webkit", use: devices["iPhone 15 Pro"], grepInvert: /@visual/ }] : []),
  ],
});
