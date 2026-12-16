// Runs the real in-page LayoutIntegrityEngine scan on offline long-page sweep fixtures
// inside a throwaway Electron window (run through scripts/run-electron.cjs), measuring
// both correctness (44123px@375x667, 47337px@320x568, mid/end defects, negative controls,
// short page, over-cap fail-closed, mid-sweep layout-change & timeout fail-closed) and real cost (ms).
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '../..');
const only = (process.argv.find((arg) => arg.startsWith('--only=')) || '').slice(7);
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-long-sweep-'));
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-long-sweep-esbuild-'));
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-long-sweep-userdata-'));
app.setPath('userData', userDataDir);

// Reap temp dirs once Chromium releases file locks on Windows.
const REAPER = `const fs = require('node:fs');
const [pid, ...dirs] = process.argv.slice(1);
const alive = () => { try { process.kill(Number(pid), 0); return true; } catch (error) { return error.code === 'EPERM'; } };
const deadline = Date.now() + 10 * 60 * 1000;
const tick = () => {
  if (!alive()) { for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch {} } return; }
  if (Date.now() < deadline) setTimeout(tick, 250);
};
tick();`;
require('node:child_process').spawn(process.execPath, ['-e', REAPER, String(process.pid), userDataDir, bundleDir, outDir], {
  detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
}).unref();

app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.on('window-all-closed', () => {});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (error) => {
  console.error(error && error.stack ? error.stack : error);
  app.exit(2);
};
process.on('unhandledRejection', fail);
process.on('uncaughtException', fail);

function buildGuideHtml({
  totalHeight,
  sectionCount = 90,
  denseItemsPerSection = 0,
  midDefectY = null,
  boundaryDefectY = null,
  endDefectY = null,
  fixedBottomObstruction = false,
  inlineScript = '',
}) {
  const headerH = 57;
  const footerH = 600;
  const bodyAreaH = Math.max(200, totalHeight - headerH - footerH);
  const blockH = Math.floor(bodyAreaH / sectionCount);
  const remainder = bodyAreaH - blockH * sectionCount;
  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    const h = i === sectionCount - 1 ? blockH + remainder : blockH;
    let extra = '';
    if (denseItemsPerSection > 0) {
      const items = [];
      for (let j = 0; j < denseItemsPerSection; j++) {
        items.push(`<li class="doc-item"><span>Muc ${i + 1}.${j + 1}</span><code>cfg_${i + 1}_${j + 1}</code></li>`);
      }
      extra = `<ul class="doc-list">${items.join('')}</ul>`;
    }
    sections.push(
      `<section class="doc-sec" style="height:${h}px">` +
      `<h2>Section ${i + 1}: Huong dan cau hinh</h2>` +
      `<p>Noi dung huong dan chi tiet cho muc ${i + 1}, kiem tra trang dai tren mobile.</p>` +
      `<div class="doc-meta"><a class="doc-link" href="#sec-${i + 1}">Xem muc ${i + 1}</a><span class="doc-code">setting_${i + 1}</span></div>` +
      extra +
      `</section>`
    );
  }

  const overlays = [];
  if (midDefectY !== null) {
    overlays.push(
      `<div class="defect-box" style="top:${midDefectY}px"><button id="mid-covered-btn" type="button">Mid Action</button><div id="mid-occluder" class="occluder"></div></div>`
    );
  }
  if (boundaryDefectY !== null) {
    overlays.push(
      `<div class="defect-box" style="top:${boundaryDefectY}px"><button id="boundary-covered-btn" type="button">Boundary Action</button><div id="boundary-occluder" class="occluder"></div></div>`
    );
  }
  if (endDefectY !== null) {
    overlays.push(
      `<div class="defect-box" style="top:${endDefectY}px"><button id="end-covered-btn" type="button">End Action</button><div id="end-occluder" class="occluder"></div></div>`
    );
  }

  const bottomBar = fixedBottomObstruction
    ? `<div id="fixed-bottom-bar" style="position:fixed;left:0;right:0;bottom:0;height:68px;background:#111;color:#fff;z-index:20;display:flex;align-items:center;padding:0 16px;">Bottom Promo Bar</div>`
    : '';

  const footerContent = fixedBottomObstruction
    ? `<footer class="site-footer" style="height:${footerH}px;position:relative;"><p>Footer summary</p><button id="footer-bottom-cta" type="button" style="position:absolute;left:24px;bottom:14px;height:40px;padding:0 16px;">Lien he ngay</button></footer>`
    : `<footer class="site-footer" style="height:${footerH}px;"><p>Footer summary</p><a id="footer-clean-link" href="#top">Quay len dau trang</a></footer>`;

  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; overflow-x: hidden; font-family: Arial, sans-serif; font-size: 14px; line-height: 20px; color: #1a1a1a; background: #fff; }
  header.site-header { position: sticky; top: 0; height: ${headerH}px; background: #18181b; color: #fff; z-index: 10; display: flex; align-items: center; padding: 0 16px; }
  main { position: relative; }
  .doc-sec { padding: 20px 16px; border-bottom: 1px solid #ececec; overflow: hidden; }
  .doc-sec h2 { font-size: 16px; line-height: 22px; margin-bottom: 8px; }
  .doc-sec p { margin-bottom: 10px; }
  .doc-meta { display: flex; gap: 12px; align-items: center; margin-bottom: 10px; }
  .doc-link { display: inline-flex; align-items: center; min-height: 32px; padding: 4px 10px; background: #f3f4f6; color: #111; text-decoration: none; border-radius: 4px; }
  .doc-code { font-family: monospace; font-size: 12px; color: #444; }
  .doc-list { list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .doc-item { display: flex; justify-content: space-between; font-size: 12px; line-height: 18px; color: #333; }
  .defect-box { position: absolute; left: 20px; width: 180px; height: 44px; z-index: 5; }
  .defect-box button { width: 180px; height: 44px; background: #fff; border: 1px solid #222; color: #111; font-size: 14px; }
  .defect-box .occluder { position: absolute; inset: 0; background: #dc2626; z-index: 6; }
  .site-footer { padding: 24px 16px; background: #f9fafb; border-top: 1px solid #e5e7eb; }
  .site-footer a { display: inline-flex; align-items: center; min-height: 36px; color: #111; }
</style>
</head>
<body>
  <header class="site-header"><span>Hestia User Guide</span></header>
  <main>${sections.join('')}${overlays.join('')}</main>
  ${footerContent}
  ${bottomBar}
  ${inlineScript ? `<script>${inlineScript}</script>` : ''}
</body>
</html>`;
}

const stride320 = Math.floor(568 * 0.8); // 454
const fixtures = [
  {
    id: 'long-375-clean',
    vp: { name: 'mobile-375', width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
    // ~2000 DOM elements & ~1100 text runs to match Hestia /huong-dan-su-dung density
    html: buildGuideHtml({ totalHeight: 44123, sectionCount: 90, denseItemsPerSection: 5 }),
  },
  {
    id: 'long-375-defects',
    vp: { name: 'mobile-375', width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
    html: buildGuideHtml({ totalHeight: 44123, sectionCount: 90, midDefectY: 22100, endDefectY: 43300 }),
  },
  {
    id: 'long-320-clean',
    vp: { name: 'mobile-320', width: 320, height: 568, deviceScaleFactor: 2, mobile: true },
    // ~2000 DOM elements & ~1100 text runs at 47337px
    html: buildGuideHtml({ totalHeight: 47337, sectionCount: 100, denseItemsPerSection: 4 }),
  },
  {
    id: 'long-320-defects',
    vp: { name: 'mobile-320', width: 320, height: 568, deviceScaleFactor: 2, mobile: true },
    html: buildGuideHtml({
      totalHeight: 47337,
      sectionCount: 100,
      midDefectY: 24000,
      boundaryDefectY: 35 * stride320 + 568 - 10 - 57, // inside main (offset by 57px header) across step 35/36 overlap
      fixedBottomObstruction: true,
    }),
  },
  {
    id: 'short-375-clean',
    vp: { name: 'mobile-375', width: 375, height: 667, deviceScaleFactor: 2, mobile: true },
    html: buildGuideHtml({ totalHeight: 1400, sectionCount: 4 }),
  },
  {
    id: 'over-cap-320',
    vp: { name: 'mobile-320', width: 320, height: 568, deviceScaleFactor: 2, mobile: true },
    html: buildGuideHtml({ totalHeight: 100000, sectionCount: 120 }),
  },
  {
    id: 'layout-change-mid-sweep-320',
    vp: { name: 'mobile-320', width: 320, height: 568, deviceScaleFactor: 2, mobile: true },
    html: buildGuideHtml({
      totalHeight: 12000,
      sectionCount: 24,
      inlineScript: `
        (() => {
          const origScrollTo = window.scrollTo.bind(window);
          let grew = false;
          window.scrollTo = function(...args) {
            const res = origScrollTo(...args);
            const top = typeof args[0] === 'object' && args[0] ? Number(args[0].top || 0) : Number(args[1] || 0);
            if (!grew && top >= 3500) {
              grew = true;
              const extra = document.createElement('div');
              extra.style.height = '3000px';
              extra.textContent = 'Dynamically appended infinite-scroll batch';
              document.querySelector('main').appendChild(extra);
            }
            return res;
          };
        })();
      `,
    }),
  },
  {
    id: 'timeout-mid-sweep-320',
    vp: { name: 'mobile-320', width: 320, height: 568, deviceScaleFactor: 2, mobile: true },
    html: buildGuideHtml({
      totalHeight: 47337,
      sectionCount: 100,
      inlineScript: `
        (() => {
          const origScrollTo = window.scrollTo.bind(window);
          const origNow = performance.now.bind(performance);
          let skewMs = 0;
          window.scrollTo = function(...args) {
            const top = typeof args[0] === 'object' && args[0] ? Number(args[0].top || 0) : Number(args[1] || 0);
            if (top >= 3000) skewMs = 2500;
            return origScrollTo(...args);
          };
          performance.now = function() { return origNow() + skewMs; };
        })();
      `,
    }),
  },
];

async function openAt(vp) {
  const win = new BrowserWindow({
    show: false, x: -4000, y: 0, useContentSize: true,
    width: vp.width, height: vp.height, skipTaskbar: true, focusable: false,
    webPreferences: { backgroundThrottling: false },
  });
  win.showInactive();
  await win.loadURL('data:text/html,<p>boot</p>');
  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  await dbg.sendCommand('Emulation.setDeviceMetricsOverride', vp);
  await dbg.sendCommand('Page.enable');
  dbg.on('message', (_event, method, params) => {
    if (method === 'Page.screencastFrame') {
      dbg.sendCommand('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    }
  });
  await dbg.sendCommand('Page.startScreencast', { format: 'jpeg', quality: 10, everyNthFrame: 1 });
  return { win, dbg };
}

async function run() {
  esbuild.buildSync({
    entryPoints: { integrity: path.join(root, 'src/main/qa/scanners/layout-integrity-engine.ts') },
    bundle: true, format: 'cjs', platform: 'node', outdir: bundleDir, logLevel: 'error',
  });
  const { LayoutIntegrityEngine } = require(path.join(bundleDir, 'integrity.js'));
  const selected = fixtures.filter((f) => !only || f.id === only);
  if (!selected.length) throw new Error(`No fixture matches --only=${only}`);

  for (const fixture of selected) {
    const htmlPath = path.join(outDir, `${fixture.id}.html`);
    fs.writeFileSync(htmlPath, fixture.html, 'utf8');
    const { win, dbg } = await openAt(fixture.vp);
    const wc = win.webContents;
    await wc.loadFile(htmlPath);
    await sleep(450);

    const dims = await wc.executeJavaScript('({ vw: window.innerWidth, vh: window.innerHeight, docH: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) })');
    const before = await wc.executeJavaScript('[window.scrollX, window.scrollY]');
    const t0 = Date.now();
    const scan = await wc.executeJavaScript(LayoutIntegrityEngine.getBrowserScanScript('sweep', { skipLayoutShift: true }));
    const wallMs = Date.now() - t0;
    const after = await wc.executeJavaScript('[window.scrollX, window.scrollY]');
    const restored = Math.abs(before[0] - after[0]) <= 1 && Math.abs(before[1] - after[1]) <= 1;

    const findings = (scan.findings || []).map((f) => ({
      kind: f.kind,
      ruleId: f.ruleId || null,
      severity: f.severity,
      selector: f.selector,
      details: f.details,
    }));
    console.log(
      `RESULT ${JSON.stringify({
        id: fixture.id,
        dims,
        measured: scan.measured,
        restored,
        wallMs,
        stats: scan.stats,
        findings,
      })}`
    );
    try { dbg.detach(); } catch {}
    win.destroy();
  }
  console.log('DONE');
}

app.whenReady().then(() => run().then(() => app.exit(0)).catch(fail));
