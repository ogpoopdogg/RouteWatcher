/* Route Watcher checks: run by .github/workflows/checks.yml on every change to the page, before it is merged.
   Opens index.html in a test browser with a stand-in database (tests/fake-firebase.js) and a stand-in Google map
   (tests/fake-maps.js, so no real map is loaded or billed), on a phone-size and a computer-size screen, on its own and
   inside a Dispatch-like page. Checks that the page starts with no errors and that the main buttons and Settings work.
   Run it here with: node tests/smoke.cjs   (needs: npm install --no-save playwright && npx playwright install chromium) */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const FAKE_FB = fs.readFileSync(path.join(__dirname, 'fake-firebase.js'), 'utf8');
const FAKE_MAPS = fs.readFileSync(path.join(__dirname, 'fake-maps.js'), 'utf8');
const SITE = 'https://app.eandccourier.ca/RouteWatcher/';

// node --check on every inline script of the page
function checkScripts() {
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  const { execFileSync } = require('child_process');
  const os = require('os');
  let m, n = 0;
  while ((m = re.exec(PAGE))) {
    if (!m[1].trim()) continue;
    const f = path.join(os.tmpdir(), `rw-inline-${n++}.js`);
    fs.writeFileSync(f, m[1]);
    execFileSync(process.execPath, ['--check', f], { stdio: 'inherit' });
  }
  console.log(`  ${n} inline scripts pass node --check`);
}

const now = Date.now();
const DATA = {
  developer: {
    dispatch_dashboard: {
      drivers: {
        g1: { name: 'Van 1', color: '#e8590c', deviceId: 'd1', lastLocation: { lat: 49.85, lng: -99.95, updatedAt: now - 30000 } },
        g2: { name: 'Van 2', color: '#1c7ed6', deviceId: 'd2', lastLocation: { lat: 49.84, lng: -99.92, updatedAt: now - 20000 } }
      },
      driver_nicknames: { g1: 'Kevyn', g2: 'Matt' }, master_config: {}
    },
    route_planner: {
      saved_routes: {
        kevyn: { savedAt: now, stops: { s1: { name: 'Acme', lat: 49.86, lng: -99.96, timestamp: now }, s2: { name: 'Bolt', lat: 49.83, lng: -99.97, timestamp: now } }, order: ['s1', 's2'] },
        matt: { savedAt: now, stops: { s3: { name: 'Cobalt', lat: 49.85, lng: -99.9, timestamp: now } }, order: ['s3'] }
      },
      checked_stops: {}, settings: { drivers: {} }
    }
  },
  requests: { r1: { status: 'new', ref_no: 1201, created_at: now - 600000, pickup: { name: 'Tire Shop', address: '1 Main', city: 'Brandon', lat: 49.845, lng: -99.94 }, delivery: { name: 'Smith' } } }
};

// A page that holds Route Watcher the way Dispatch's Map tab does, and keeps the messages it gets
const PARENT = `<!DOCTYPE html><html><body style="margin:0"><iframe id="rw" src="${SITE}index.html?in=dispatch" style="width:100vw;height:100vh;border:0"></iframe>
<script>window.got = []; addEventListener('message', (e) => { if (e.source === document.getElementById('rw').contentWindow) got.push(e.data); });
window.hasSettings = () => document.getElementById('rw').contentWindow.postMessage({ type: 'ec-has-settings' }, '*');</script></body></html>`;

async function open(browser, { w, h, framed }) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.stack || e).slice(0, 400)));
  await page.addInitScript((d) => {
    window.__FAKE = { user: { uid: 'u1', email: 'justin@ec.com' }, data: d };
    try { localStorage.setItem('ec_signed_in', '1'); } catch (e) { /* */ }
  }, DATA);
  // nothing reaches the real database, the real site or other servers (routes added later win over these)
  await page.route(/firebaseio\.com|firebasedatabase\.app|googleapis\.com\/identitytoolkit|securetoken/, (r) => r.fulfill({ status: 204, body: '' }));
  await page.route(/app\.eandccourier\.ca\//, (r) => r.fulfill({ status: 404, body: '' }));
  await page.route(/gstatic\.com\/firebasejs\/.*firebase-app-compat\.js/, (r) => r.fulfill({ contentType: 'text/javascript', body: FAKE_FB }));
  await page.route(/gstatic\.com\/firebasejs\/.*-(auth|database)-compat\.js/, (r) => r.fulfill({ contentType: 'text/javascript', body: '' }));
  await page.route(/maps\.googleapis\.com\/maps\/api\/js/, (r) => r.fulfill({ contentType: 'text/javascript', body: FAKE_MAPS }));
  await page.route(/maps\.(googleapis|gstatic)\.com\/(?!maps\/api\/js)/, (r) => r.fulfill({ status: 204, body: '' }));
  await page.route(/cloudfunctions\.net/, (r) => r.fulfill({ status: 204, body: '' }));
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 204, body: '' }));
  await page.route(/app\.eandccourier\.ca\/RouteWatcher\/(index\.html)?(\?.*)?$/, (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.route(/app\.eandccourier\.ca\/RouteWatcher\/sw\.js/, (r) => r.fulfill({ status: 404, body: '' }));
  await page.route(/app\.eandccourier\.ca\/RouteWatcher\/(?!index\.html|sw\.js|\?|$)/, (r) => {
    const f = path.join(ROOT, new URL(r.request().url()).pathname.replace(/^\/RouteWatcher\//, ''));
    if (fs.existsSync(f) && fs.statSync(f).isFile()) r.fulfill({ body: fs.readFileSync(f) }); else r.fulfill({ status: 404, body: '' });
  });
  await page.route('https://app.eandccourier.ca/test-parent.html', (r) => r.fulfill({ contentType: 'text/html', body: PARENT }));
  await page.goto(framed ? 'https://app.eandccourier.ca/test-parent.html' : `${SITE}index.html`);
  const rw = framed ? await (await page.waitForSelector('#rw')).contentFrame() : page.mainFrame();
  await rw.waitForFunction(() => typeof map !== 'undefined' && !!map && !!currentUserId && !document.getElementById('ecRtBox').hidden, null, { timeout: 20000 });
  return { ctx, page, rw, errors };
}

(async () => {
  console.log('Route Watcher checks');
  checkScripts();
  const browser = await chromium.launch();
  try {
    for (const [label, w, h] of [['phone', 390, 800], ['computer', 1400, 800]]) {
      for (const framed of [false, true]) {
        const name = `${label}${framed ? ', inside Dispatch' : ', on its own'}`;
        const { ctx, page, rw, errors } = await open(browser, { w, h, framed });
        // Show Routes is the tool bar button everywhere; the old big buttons are gone
        assert.ok(await rw.isVisible('#ecToolRoutes'), `${name}: Show Routes in the tool bar`);
        assert.strictEqual(await rw.locator('#ecRtBtn, #ecRtPast').count(), 0, `${name}: no big Show/Past Routes buttons`);
        await rw.click('#ecToolRoutes');
        await rw.waitForSelector('#ecRtPanel:not([hidden])');
        assert.strictEqual(await rw.getAttribute('#ecToolRoutes', 'aria-pressed'), 'true', `${name}: Show Routes lit`);
        // the list is on top: the point in its middle is the list itself, not the tool bar or the driver buttons
        assert.ok(await rw.evaluate(() => { const r = document.getElementById('ecRtPanel').getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(20, r.height / 2)); return !!el && !!el.closest('#ecRtPanel'); }), `${name}: the Show Routes list is not covered`);
        await rw.click('#ecToolRoutes');
        // Sign out: only on its own; inside Dispatch, Dispatch has its own sign out
        assert.strictEqual(await rw.locator('#signOutBtn').count(), framed ? 0 : 1, `${name}: Sign out button ${framed ? 'gone inside Dispatch' : 'there on its own'}`);
        // Settings: the gear on its own; Dispatch's Settings > Map tab opens it inside Dispatch (no gear there)
        if (framed) {
          assert.ok(await rw.isVisible('#settingsGearBtn'), `${name}: the gear stays until Dispatch says it has the Map settings buttons`);
          await page.evaluate(() => hasSettings());
          await rw.waitForSelector('#settingsGearBtn', { state: 'hidden' });
          await page.waitForFunction(() => got.some((m) => m && m.type === 'ec-map-colours' && Array.isArray(m.dark) && m.dark.length > 3));
          // Map opened again in Dispatch: after waking up it says it has drawn itself (Dispatch uncovers it then)
          await page.evaluate(() => document.getElementById('rw').contentWindow.postMessage({ type: 'ec-wake' }, '*'));
          await page.waitForFunction(() => got.some((m) => m && m.type === 'ec-painted'), null, { timeout: 3000 });
          await page.evaluate(() => document.getElementById('rw').contentWindow.postMessage({ type: 'ec-open-settings', tab: 'past' }, '*'));
          await rw.waitForFunction(() => document.getElementById('settingsModal').style.display === 'flex');
          assert.strictEqual(await rw.getAttribute('#settingsModal', 'data-tab'), 'past', `${name}: Dispatch can open Past routes`);
          // a message from anywhere else is ignored
          await rw.evaluate(() => { closeSettings(); window.postMessage({ type: 'ec-open-settings', tab: 'view' }, '*'); });
          await rw.waitForTimeout(300);
          assert.notStrictEqual(await rw.evaluate(() => document.getElementById('settingsModal').style.display), 'flex', `${name}: only Dispatch can open Settings`);
          // Dispatch's waiting pickups become pins
          await page.evaluate(() => document.getElementById('rw').contentWindow.postMessage({ type: 'ec-pickups', list: [{ id: 'r9', no: '1209', name: 'Box Co', lat: 49.8, lng: -99.9, late: true }] }, '*'));
          await rw.waitForFunction(() => ecPu.list.some((p) => p.id === 'r9'));
          await rw.evaluate(() => openSettings());
        } else {
          assert.ok(await rw.isVisible('#settingsGearBtn'), `${name}: gear on its own`);
          await rw.click('#settingsGearBtn');
        }
        await rw.waitForFunction(() => document.getElementById('settingsModal').style.display === 'flex');
        const tabs = await rw.$$eval('#ecSetTabs .ec-set-tab', (bs) => bs.filter((b) => b.offsetParent).map((b) => b.textContent.trim()));
        assert.deepStrictEqual(tabs, ['Map & icons', 'Vans & GPS', 'Past routes'], `${name}: Settings tabs`);
        await rw.click('#ecSetTabs .ec-set-tab[data-tab="view"]');
        const groups = await rw.$$eval('#ecCzBox .ec-cz-gh', (hs) => hs.map((x) => x.textContent.trim()));
        assert.deepStrictEqual(groups, ['Map', 'Van icons', 'Fun extras'], `${name}: Map & icons groups`);
        await rw.click('#ecSetTabs .ec-set-tab[data-tab="past"]');
        assert.ok(await rw.isVisible('#ecSetPast'), `${name}: Past routes tab opens`);
        await rw.evaluate(() => closeSettings());
        if (!framed) assert.ok(await rw.evaluate(() => ecPu.list.some((p) => p.id === 'r1')), `${name}: reads the waiting pickups itself`);
        // drag a bottom driver button onto the first one: new order on the bottom and top buttons, saved (mouse)
        if (label === 'computer') {
          await rw.evaluate(() => ecSetDriverOrder(null));
          const at = (id) => rw.$eval(`#driverBadges .driver-badge[data-driver-id="${id}"]`, (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
          const from = await at('g2'), to = await at('g1');
          await page.mouse.move(from.x, from.y); await page.mouse.down();
          for (let i = 1; i <= 10; i++) { await page.mouse.move(from.x + (to.x - from.x) * i / 10, from.y + (to.y - from.y) * i / 10); await page.waitForTimeout(15); }
          await page.mouse.up();
          await rw.waitForTimeout(100);
          assert.deepStrictEqual(await rw.$$eval('#driverBadges .driver-badge', (bs) => bs.map((b) => b.dataset.driverId)), ['g2', 'g1'], `${name}: bottom buttons dragged`);
          assert.deepStrictEqual(await rw.$$eval('#mapDriverControl .driver-entry', (bs) => bs.map((b) => b.dataset.driverId)), ['g2', 'g1'], `${name}: top buttons follow`);
          assert.deepStrictEqual(await rw.evaluate(() => ecDriverOrder), ['g2', 'g1'], `${name}: order saved`);
          await rw.evaluate(() => ecSetDriverOrder(null));
        }
        // Waking from the 5-minute no-use sleep: "Welcome back" covers the map until fresh data is in, then fades away;
        // the browser saying "offline" while asleep (Wi-Fi coming back after a computer/phone sleep) is no red bar
        await rw.evaluate(() => { ecLastInteractionAt = Date.now() - 6 * 60 * 1000; ecCheckIdle(); window.dispatchEvent(new Event('offline')); });
        assert.ok(await rw.evaluate(() => ecIdlePaused && !document.getElementById('ecOfflineBanner').classList.contains('visible')), `${name}: asleep, no red bar`);
        await rw.evaluate(() => ecNoteInteraction({ type: 'keydown' }));
        assert.ok(await rw.evaluate(() => ecWake.on && document.getElementById('ecWake').classList.contains('on') && /Welcome back/.test(document.getElementById('ecWake').textContent)), `${name}: Welcome back on waking`);
        await rw.waitForFunction(() => !ecWake.on && ecWake.ok && !document.getElementById('ecWake').classList.contains('on'), null, { timeout: 6000 });
        // A new version while someone is busy (Settings open): no reload yet and no button to tap; it waits for a quiet moment
        assert.strictEqual(await rw.evaluate(() => ecUpdateCheck()), false, `${name}: no service worker here: no new version`);
        await rw.evaluate(() => { openSettings(); ecUpdateReady = true; ecUpdateMaybeApply('timer'); ecLastInteractionAt = Date.now() - 60000; ecUpdateWaitTick(); });
        assert.ok(await rw.evaluate(() => !ecUpdateReloading && !!ecUpdateWaitTimer && !document.getElementById('ecUpdateBar')), `${name}: busy: waits, no button`);
        await rw.evaluate(() => { closeSettings(); ecUpdateReady = false; clearInterval(ecUpdateWaitTimer); ecUpdateWaitTimer = null; ecLastInteractionAt = Date.now(); });
        // PIN lock: a computer that slept shows the PIN screen; never inside Dispatch. (Off on real phones too, which have a
        // touch screen instead of a mouse; both test sizes here use a mouse, so the lock is on for both on their own.)
        assert.strictEqual(await rw.evaluate(() => ecPinOn), !framed, `${name}: PIN lock ${framed ? 'off' : 'on'}`);
        await rw.evaluate(() => { ecPinLastBeat = Date.now() - 3 * 60 * 1000; ecPinCheck(); }); // as if the computer had slept 3 min
        if (!framed && label === 'phone') {
          assert.ok(await rw.evaluate(() => ecPinLocked), `${name}: locked after sleep`);
          await rw.evaluate(() => ecPinRelease());
        } else if (!framed) {
          await rw.waitForSelector('#ecPinLock #ecPinPw');
          await rw.fill('#ecPinPw', 'pass123');
          await rw.click('#ecPinLock .ec-pin-go');
          await rw.waitForFunction(() => ecPinMode === 'make');
          await page.keyboard.type('2580');
          await rw.waitForFunction(() => ecPinMode === 'again');
          await page.keyboard.type('2580');
          await rw.waitForFunction(() => !ecPinLocked);
          // the PIN is kept in the database (admins can see it in Settings), nothing on the computer
          assert.strictEqual(await rw.evaluate(() => (__fakeDb.get('developer/dispatch_dashboard/pins/u1') || {}).pin), '2580', `${name}: PIN saved in the database`);
          assert.ok(!(await rw.evaluate(() => Object.keys(localStorage).some((k) => (localStorage.getItem(k) || '').includes('2580')))), `${name}: no PIN on the computer`);
          await rw.evaluate(() => { openSettings(); ecSetTab('vehicles'); });
          await rw.click('#ecPinListToggle');
          await rw.waitForFunction(() => /justin@ec\.com/.test(document.getElementById('ecPinList').textContent) && /2580/.test(document.getElementById('ecPinList').textContent));
          await rw.evaluate(() => closeSettings());
          // asleep long enough for the no-use pause: waking behind the PIN screen turns live data back on at once
          await rw.evaluate(() => { ecLastInteractionAt = Date.now() - 10 * 60 * 1000; ecPauseForIdle(); ecPinLastBeat = Date.now() - 10 * 60 * 1000; ecPinCheck(); });
          assert.ok(await rw.evaluate(() => ecPinLocked && !ecIdlePaused), `${name}: live data awake behind the PIN screen`);
          await page.keyboard.type('1111');
          await rw.waitForFunction(() => /Wrong PIN/.test(document.querySelector('#ecPinLock .ec-pin-msg').textContent));
          await page.keyboard.type('2580');
          await rw.waitForFunction(() => !ecPinLocked);
        } else {
          assert.strictEqual(await rw.evaluate(() => ecPinLocked), false, `${name}: no PIN screen inside Dispatch`);
        }
        // Show Track's full-screen map: no Stop List there; the map tool bar moves to its top right corner and works there,
        // then goes back to the main map when it closes (Justin, 2026-12-30)
        await rw.evaluate(() => {
          const t = Date.now();
          historicalTracks.g1 = [{ lat: 49.85, lng: -99.95, timestamp: t - 600000 }, { lat: 49.86, lng: -99.96, timestamp: t }];
          historicalStopEvents.g1 = [{ lat: 49.86, lng: -99.96, startTime: t - 300000, endTime: t, duration: 300 }];
          openDriverModal('g1');
          openFullScreenHistoricalOverlay('g1');
        });
        assert.ok(await rw.evaluate(() => !!document.querySelector('#historicalOverlay .overlay-map #ecTools') && ecTool.where === 'track'), `${name}: tool bar on the Show Track map`);
        assert.ok(await rw.isVisible('#historicalOverlay #ecTools'), `${name}: tool bar shows on the Show Track map`);
        assert.ok(await rw.evaluate(() => { const b = document.getElementById('ecTools').getBoundingClientRect(); return b.right > innerWidth - 40 && b.top < 140; }), `${name}: tool bar in the top right corner`);
        assert.strictEqual(await rw.locator('#historicalOverlay .ec-contact-list').count(), 0, `${name}: no Stop List on the Show Track map`);
        await rw.click('#historicalOverlay .ec-tool[data-tool="measure"]');
        assert.strictEqual(await rw.getAttribute('#historicalOverlay .ec-tool[data-tool="measure"]', 'aria-pressed'), 'true', `${name}: Measure on, on the Show Track map`);
        assert.ok(await rw.isVisible('#historicalOverlay #ecToolHint'), `${name}: Measure box on the Show Track map`);
        await rw.evaluate(() => { closeHistoricalOverlay(); closeDriverModal(); });
        assert.ok(await rw.evaluate(() => document.getElementById('mainMapWrapper').contains(document.getElementById('ecTools')) && ecTool.where === 'main' && !ecTool.mode), `${name}: tool bar back on the main map, Measure off`);
        assert.ok(await rw.isVisible('#ecTools'), `${name}: tool bar shows on the main map again`);
        assert.deepStrictEqual(errors, [], `${name}: no page errors`);
        console.log(`  ok: ${name}`);
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log('Route Watcher checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
