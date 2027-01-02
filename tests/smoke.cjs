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

async function open(browser, { w, h, framed, data, history, shift, bg, calls }) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  if (shift) await page.clock.install({ time: Date.now() + shift }); // (the page's clock only; it keeps running)
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.stack || e).slice(0, 400)));
  await page.addInitScript((d) => {
    window.__FAKE = { user: { uid: 'u1', email: 'justin@ec.com' }, data: d };
    try { localStorage.setItem('ec_signed_in', '1'); } catch (e) { /* */ }
  }, data || DATA);
  // nothing reaches the real database, the real site or other servers (routes added later win over these)
  await page.route(/firebaseio\.com|firebasedatabase\.app|googleapis\.com\/identitytoolkit|securetoken/, (r) => r.fulfill({ status: 204, body: '' }));
  await page.route(/app\.eandccourier\.ca\//, (r) => r.fulfill({ status: 404, body: '' }));
  await page.route(/gstatic\.com\/firebasejs\/.*firebase-app-compat\.js/, (r) => r.fulfill({ contentType: 'text/javascript', body: FAKE_FB }));
  await page.route(/gstatic\.com\/firebasejs\/.*-(auth|database)-compat\.js/, (r) => r.fulfill({ contentType: 'text/javascript', body: '' }));
  await page.route(/maps\.googleapis\.com\/maps\/api\/js/, (r) => r.fulfill({ contentType: 'text/javascript', body: FAKE_MAPS }));
  await page.route(/maps\.(googleapis|gstatic)\.com\/(?!maps\/api\/js)/, (r) => r.fulfill({ status: 204, body: '' }));
  await page.route(/cloudfunctions\.net/, (r) => { if (calls) calls.push(r.request().url()); r.fulfill({ status: 204, body: '' }); });
  // GPS history (Show Track, Driver Log): a stand-in track, when the check gives one
  if (history) await page.route(/cloudfunctions\.net\/pajApi\?action=history/, (r) => {
    const u = new URL(r.request().url());
    history.calls.push(u.searchParams.get('deviceId'));
    if (history.urls) history.urls.push(u.search);
    r.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: history.points(+u.searchParams.get('dateStart'), +u.searchParams.get('dateEnd')) }) });
  });
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.fulfill({ status: 204, body: '' }));
  await page.route(/app\.eandccourier\.ca\/RouteWatcher\/(index\.html)?(\?.*)?$/, (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.route(/app\.eandccourier\.ca\/RouteWatcher\/sw\.js/, (r) => r.fulfill({ status: 404, body: '' }));
  await page.route(/app\.eandccourier\.ca\/RouteWatcher\/(?!index\.html|sw\.js|\?|$)/, (r) => {
    const f = path.join(ROOT, new URL(r.request().url()).pathname.replace(/^\/RouteWatcher\//, ''));
    if (fs.existsSync(f) && fs.statSync(f).isFile()) r.fulfill({ body: fs.readFileSync(f) }); else r.fulfill({ status: 404, body: '' });
  });
  await page.route('https://app.eandccourier.ca/test-parent.html', (r) => r.fulfill({ contentType: 'text/html', body: bg ? PARENT.replace('?in=dispatch', '?in=dispatch&bg=1') : PARENT }));
  await page.goto(framed ? 'https://app.eandccourier.ca/test-parent.html' : `${SITE}index.html`);
  const rw = framed ? await (await page.waitForSelector('#rw')).contentFrame() : page.mainFrame();
  if (bg) await rw.waitForFunction(() => typeof currentUserId !== 'undefined' && !!currentUserId && typeof dashboardLoaded !== 'undefined' && dashboardLoaded, null, { timeout: 20000 });
  else await rw.waitForFunction(() => typeof map !== 'undefined' && !!map && !!currentUserId && !document.getElementById('ecRtBox').hidden, null, { timeout: 20000 });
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
        // Phones, on their own and inside Dispatch (Justin, 2027-01-02): the bottom cards as small square cards, 4 on a line,
        // on a strip along the bottom of the map (they replace the name buttons); the mic just above them on the right
        const bottomShown = await rw.evaluate(() => getComputedStyle(document.getElementById('driverBadges')).display !== 'none');
        assert.strictEqual(bottomShown, true, `${name}: bottom driver cards shown`);
        if (label === 'phone') {
          const sq = await rw.evaluate(() => {
            const d = document.getElementById('driverBadges'), w = document.getElementById('mainMapWrapper'), s = document.getElementById('ecSearch').getBoundingClientRect();
            const cards = [...d.querySelectorAll('.driver-badge')].map((c) => c.getBoundingClientRect()), dr = d.getBoundingClientRect(), wr = w.getBoundingClientRect();
            return { inMap: d.parentNode === w, phone: document.documentElement.classList.contains('ec-phone-map'), n: cards.length,
              square: cards.every((r) => Math.abs(r.width - r.height) < 1.5), size: Math.round(cards[0].width), oneRow: cards.every((r) => Math.abs(r.top - cards[0].top) < 1),
              bottom: Math.round(wr.bottom - dr.bottom), below: dr.top > s.bottom + 100, full: dr.left <= 1 && dr.right >= innerWidth - 1,
              foot: !!d.querySelector('.driver-badge .ec-sb-foot .ec-sb-bar'), dot: !!d.querySelector('.driver-badge .ec-gps-dot') };
          });
          assert.ok(sq.inMap && sq.phone && sq.n === 2 && sq.square && sq.oneRow && sq.size >= 85 && sq.size <= 100 && sq.bottom === 0 && sq.below && sq.full && sq.foot && sq.dot,
            `${name}: square cards, 4 on a line, along the bottom of the map ${JSON.stringify(sq)}`);
          const mic = await rw.evaluate(() => { const m = document.getElementById('ecVoiceBtn').getBoundingClientRect(), c = document.getElementById('driverBadges').getBoundingClientRect();
            return { above: m.bottom <= c.top, gap: Math.round(c.top - m.bottom), right: Math.round(innerWidth - m.right) }; });
          assert.ok(mic.above && mic.gap <= 14 && mic.right <= 14, `${name}: mic just above the cards, on the right ${JSON.stringify(mic)}`);
          // tap a card = the map goes to the van (no driver window); hold = Who's driving + ETA to
          await rw.evaluate(() => { window.__found = null; const real = showDriverLocation; window.showDriverLocation = (id) => { window.__found = id; real(id); }; });
          await rw.click('#driverBadges .driver-badge[data-driver-id="g2"]');
          assert.ok(await rw.evaluate(() => !activeModalDriverId && window.__found === 'g2'), `${name}: tapping a card finds the van`);
          const cb = await rw.$eval('#driverBadges .driver-badge[data-driver-id="g2"]', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
          await page.mouse.move(cb.x, cb.y); await page.mouse.down(); await rw.waitForTimeout(800); await page.mouse.up();
          await rw.waitForSelector('.ec-eta-menu', { state: 'attached' });
          assert.ok(await rw.evaluate(() => /ETA to/i.test(document.querySelector('.ec-eta-menu').textContent) && document.querySelector('.ec-eta-menu').classList.contains('has-who')), `${name}: holding a card: Who's driving + ETA to`);
          await page.keyboard.press('Escape');
          // the ETA: a gold band over the bottom of that card (nothing moves)
          await rw.evaluate(() => { const all = ecEtaLoad(); all.g2 = { text: '12 Min - 6.4 KM', at: Date.now() }; ecEtaSave(all); ecEtaSyncLabels(); });
          assert.ok(await rw.evaluate(() => { const b = document.querySelector('#driverBadges .driver-badge[data-driver-id="g2"]'), l = b && b.querySelector('.ec-badge-eta');
            if (!l) return false; const r = l.getBoundingClientRect(), br = b.getBoundingClientRect(); return r.left >= br.left - 0.5 && r.right <= br.right + 0.5 && Math.abs(r.bottom - br.bottom) < 1.5 && r.top > br.top; }), `${name}: ETA band on the card`);
          await rw.evaluate(() => { const all = ecEtaLoad(); delete all.g2; ecEtaSave(all); ecEtaSyncLabels(); window.showDriverLocation = window.showDriverLocation; });
        }
        // One map on computers (Justin, 2026-12-30): no top name buttons on a computer on its own (bottom buttons find vans);
        // phones: the square cards instead of the name buttons (2027-01-02)
        const topShown = label === 'computer' && framed;
        assert.strictEqual(await rw.isVisible('#mapDriverControl'), topShown, `${name}: top name buttons ${topShown ? 'shown' : 'gone'}`);
        // Header buttons (Justin, 2026-12-31): Follow, Show Routes, Saved points, Fit in the header; Box zoom, Measure,
        // Nearest van and Fit all are gone. Computers on their own: exactly in the middle of the header.
        const hdr = await rw.evaluate(() => {
          const ids = ['ecTools', 'ecPointsBtn', 'ecFitBtn'];
          const inHdr = ids.every((id) => document.querySelector('#app > header #ecHdrTools #' + id));
          const btns = [...document.querySelectorAll('#ecHdrTools button')].filter((b) => b.offsetParent);
          const hr = document.querySelector('#app > header').getBoundingClientRect();
          const l = Math.min(...btns.map((b) => b.getBoundingClientRect().left)), r = Math.max(...btns.map((b) => b.getBoundingClientRect().right));
          const sizes = new Set(btns.map((b) => Math.round(b.getBoundingClientRect().width) + 'x' + Math.round(b.getBoundingClientRect().height)));
          const inside = btns.every((b) => { const x = b.getBoundingClientRect(); return x.top >= hr.top && x.bottom <= hr.bottom; });
          // nothing in the header overlaps another thing
          const parts = [...document.querySelectorAll('#app > header > div:first-child > *, #ecHdrTools button, #app > header .header-controls button')].filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect());
          let overlap = false;
          for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) { const a = parts[i], b = parts[j]; if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlap = true; }
          return { inHdr, n: btns.length, mid: Math.abs((l + r) / 2 - (hr.left + hr.width / 2)), sizes: sizes.size, inside, overlap,
            old: document.querySelectorAll('[data-tool="box"], [data-tool="measure"], [data-tool="nearest"], [data-tool="fit"], #ecToolLayer, #dispatch-map .ec-main-fit-ctl').length };
        });
        assert.ok(hdr.inHdr && hdr.n === 4 && hdr.sizes === 1 && hdr.inside, `${name}: 4 same-size header buttons ${JSON.stringify(hdr)}`);
        assert.strictEqual(hdr.old, 0, `${name}: old map tools gone`);
        assert.ok(!hdr.overlap, `${name}: nothing overlaps in the header`);
        if (label === 'computer' && !framed) assert.ok(hdr.mid < 2, `${name}: header buttons centred (${hdr.mid})`);
        assert.ok(await rw.isVisible('#ecToolRoutes') && await rw.isVisible('#ecHdrTools [data-tool="follow"]'), `${name}: Follow + Show Routes in the header`);
        await rw.click('#ecFitBtn'); // works (no error)
        await rw.click('#ecPointsBtn');
        await rw.waitForSelector('#ecPointsPanel:not([hidden])');
        await rw.click('#ecPointsBtn');
        assert.strictEqual(await rw.locator('#ecRtBtn, #ecRtPast').count(), 0, `${name}: no big Show/Past Routes buttons`);
        await rw.click('#ecToolRoutes');
        await rw.waitForSelector('#ecRtPanel:not([hidden])');
        assert.strictEqual(await rw.getAttribute('#ecToolRoutes', 'aria-pressed'), 'true', `${name}: Show Routes lit`);
        // the list is on top: the point in its middle is the list itself, not the tool bar or the driver buttons
        assert.ok(await rw.evaluate(() => { const r = document.getElementById('ecRtPanel').getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(20, r.height / 2)); return !!el && !!el.closest('#ecRtPanel'); }), `${name}: the Show Routes list is not covered`);
        await rw.click('#ecToolRoutes');
        // Sign out: only on its own; inside Dispatch, Dispatch has its own sign out
        assert.strictEqual(await rw.locator('#signOutBtn').count(), framed ? 0 : 1, `${name}: Sign out button ${framed ? 'gone inside Dispatch' : 'there on its own'}`);
        // Phones (Justin, 2027-01-01): one button on the right of the header, a real gear; Sign out is inside Settings.
        // The crown's pin is green. Computers keep their header as it was.
        if (!framed) assert.strictEqual(await rw.isVisible('#signOutBtn'), label !== 'phone', `${name}: Sign out in the header ${label === 'phone' ? 'moved into Settings' : 'stays'}`);
        assert.ok(await rw.evaluate((ph) => { const real = document.querySelector('#settingsGearBtn .ec-gear-real'), old = document.querySelector('#settingsGearBtn .ec-gear-old');
          return ph ? !!real.getBoundingClientRect().width && !old.getBoundingClientRect().width : !real.getBoundingClientRect().width && !!old.getBoundingClientRect().width; }, label === 'phone'), `${name}: ${label === 'phone' ? 'a real gear' : 'the gear as it was'}`);
        if (label === 'phone') assert.ok(await rw.evaluate(() => /icon3-green/.test(getComputedStyle(document.querySelector('#app > header .header-logo')).content) &&
          /52, 210, 123/.test(getComputedStyle(document.querySelector('#app > header .ec-logo-pulse')).boxShadow)), `${name}: green pin in the crown`);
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
        assert.strictEqual(await rw.isVisible('#ecSetSignOut'), label === 'phone' && !framed, `${name}: Sign out in Settings only on a phone on its own`);
        const tabs = await rw.$$eval('#ecSetTabs .ec-set-tab', (bs) => bs.filter((b) => b.offsetParent).map((b) => b.textContent.trim()));
        assert.deepStrictEqual(tabs, ['Map & icons', 'Vans & GPS'], `${name}: Settings tabs (Past routes is out of Settings)`);
        await rw.click('#ecSetTabs .ec-set-tab[data-tab="view"]');
        const groups = await rw.$$eval('#ecCzBox .ec-cz-gh', (hs) => hs.map((x) => x.textContent.trim()));
        assert.deepStrictEqual(groups, ['Map', 'Van icons', 'Fun extras'], `${name}: Map & icons groups`);
        await rw.evaluate(() => closeSettings());
        // hold the Show Routes button = Past routes on its own (Justin, 2026-12-30); Show Routes itself stays off
        const rb = await rw.$eval('#ecToolRoutes', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        await page.mouse.move(rb.x, rb.y); await page.mouse.down(); await rw.waitForTimeout(800); await page.mouse.up();
        await rw.waitForFunction(() => document.getElementById('settingsModal').style.display === 'flex');
        assert.ok(await rw.evaluate(() => document.getElementById('settingsModal').dataset.tab === 'past' && !!document.getElementById('ecSetPast').offsetParent
          && !document.getElementById('ecSetTabs').offsetParent && document.getElementById('ecSetTitle').textContent === 'Past routes'
          && document.getElementById('ecToolRoutes').getAttribute('aria-pressed') === 'false'), `${name}: holding Show Routes opens Past routes`);
        await rw.evaluate(() => { closeSettings(); openSettings(); });
        assert.strictEqual(await rw.evaluate(() => document.getElementById('settingsModal').dataset.tab), 'view', `${name}: the gear opens Settings again, not Past routes`);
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
        // The PIN lock was taken out (Justin, 2026-12-30): a computer that slept never shows a PIN screen
        assert.ok(await rw.evaluate(() => typeof ecPinCheck === 'undefined' && !document.getElementById('ecPinLock') && !document.getElementById('ecPinListToggle')), `${name}: no PIN lock`);
        await rw.evaluate(() => { ecLastInteractionAt = Date.now(); ecWakeBeatAt = Date.now() - 3 * 60 * 1000; ecWakeGapCheck(true); }); // as if the computer had slept 3 min
        assert.ok(await rw.evaluate(() => ecWake.on && !document.documentElement.classList.contains('ec-pin-locked')), `${name}: after sleep: Welcome back, no PIN`);
        await rw.waitForFunction(() => !ecWake.on, null, { timeout: 15000 });
        // Show Track's full-screen map: no Stop List there; the map tool bar moves to its top right corner and works there,
        // then goes back to the main map when it closes (Justin, 2026-12-30)
        await rw.evaluate(() => {
          const t = Date.now();
          historicalTracks.g1 = [{ lat: 49.85, lng: -99.95, timestamp: t - 600000 }, { lat: 49.86, lng: -99.96, timestamp: t }];
          historicalStopEvents.g1 = [{ lat: 49.86, lng: -99.96, startTime: t - 300000, endTime: t, duration: 300 }];
          openDriverModal('g1');
        });
        await rw.waitForFunction(() => !!driverModalMap && ecTool.where === 'modal'); // the driver window's map is made just after it opens
        // Day summary (Justin, 2026-12-30): made from the Show Track data, waits while the full-screen map is open
        await rw.evaluate(() => {
          const t = Date.now(), raw = [];
          for (let i = 0; i <= 20; i++) raw.push({ lat: 49.85 + i * 0.001, lng: -99.95, timestamp: t - (20 - i) * 60000, speed: i === 7 ? 62 : 30 });
          historicalOverlayOpen = true;
          ecSumBuild('g1', raw, [{ lat: 49.86, lng: -99.95, startTime: t - 600000, endTime: t - 300000, duration: 300 }], t - 3600000, t);
        });
        assert.ok(await rw.evaluate(() => { const b = document.getElementById('ecSumBox'); return !b.hidden && !b.classList.contains('glow') && /62 km\/h/.test(b.textContent) && /5m/.test(b.textContent); }), `${name}: day summary made, no glow yet`);
        await rw.evaluate(() => { historicalOverlayOpen = false; openFullScreenHistoricalOverlay('g1'); });
        assert.ok(await rw.evaluate(() => !!document.querySelector('#historicalOverlay .overlay-map #ecTools') && ecTool.where === 'track'), `${name}: tool bar on the Show Track map`);
        assert.ok(await rw.isVisible('#historicalOverlay #ecTools'), `${name}: tool bar shows on the Show Track map`);
        assert.ok(await rw.evaluate(() => { const b = document.getElementById('ecTools').getBoundingClientRect(); return b.right > innerWidth - 40 && b.top < 140; }), `${name}: tool bar in the top right corner`);
        assert.strictEqual(await rw.locator('#historicalOverlay .ec-contact-list').count(), 0, `${name}: no Stop List on the Show Track map`);
        await rw.click('#historicalOverlay .ec-tool[data-tool="follow"]');
        assert.strictEqual(await rw.getAttribute('#historicalOverlay .ec-tool[data-tool="follow"]', 'aria-pressed'), 'true', `${name}: picking a van to follow, on the Show Track map`);
        assert.ok(await rw.isVisible('#historicalOverlay #ecToolHint'), `${name}: van picker on the Show Track map`);
        // closing it: the tool bar goes to the driver window's map (top right), whose route button shows only this driver's
        // route; no Stop List, Clear Track or Show route button in the driver window any more (Justin, 2026-12-30)
        await rw.evaluate(() => closeHistoricalOverlay());
        assert.ok(await rw.evaluate(() => document.getElementById('driverMapBox').contains(document.getElementById('ecTools')) && ecTool.where === 'modal' && !ecTool.mode), `${name}: tool bar on the driver window map`);
        assert.ok(await rw.isVisible('#driverMapBox #ecTools'), `${name}: tool bar shows on the driver window map`);
        assert.ok(await rw.evaluate(() => { const b = document.getElementById('ecSumBox'); return b.classList.contains('glow') && b.classList.contains('is-new'); }), `${name}: day summary glows when the Show Track map closes`);
        await rw.hover('#ecSumBox');
        assert.ok(await rw.evaluate(() => !document.getElementById('ecSumBox').classList.contains('is-new')), `${name}: NEW tag goes on touch`);
        assert.strictEqual(await rw.getAttribute('.driver-modal .close-modal-btn', 'aria-label'), 'Close', `${name}: close button`);
        assert.strictEqual(await rw.locator('#historicalStopList, #ecRouteBtn, .driver-modal button[onclick="clearHistoricalTrack()"]').count(), 0, `${name}: no Stop List, Clear Track or Show route in the driver window`);
        assert.strictEqual(await rw.getAttribute('#ecToolRoutes', 'aria-label'), 'Show route', `${name}: route button is this driver's Show route`);
        await rw.click('#driverMapBox #ecToolRoutes');
        await rw.waitForFunction(() => ecRoute.on || /route/i.test(document.getElementById('routePlanMsg').textContent));
        assert.ok(await rw.evaluate(() => !ecRmap.on), `${name}: not every driver's routes`);
        await rw.evaluate(() => ecRouteOff());
        // Driver list From/To = the exact time on this van (Justin, 2026-12-30)
        assert.ok(await rw.evaluate(() => {
          const T = Date.UTC(2026, 11, 29, 13, 2, 30), H = 3600000;
          const a = ecShiftExactWindow([{ in: T, out: T + 8 * H, vehicleId: 'g1' }], 'g1');
          const b = ecShiftExactWindow([{ in: T, out: T + 8 * H, vehicleId: 'g1', vans: { x: { at: T, vehicleId: 'g2', how: 'pick' }, y: { at: T + 2 * H, vehicleId: 'g1', how: 'pick' } } }], 'g1');
          const c = ecShiftExactWindow([{ in: T, vehicleId: 'g1' }], 'g1');
          const d = ecShiftExactWindow([{ in: T, out: T + 5 * H, vehicleId: 'g2' }], 'g1');
          const m = 60000, fl = x => Math.floor(x / m) * m, ce = x => Math.ceil(x / m) * m;
          return a.onVan && a.start === fl(T) && a.end === ce(T + 8 * H) && !a.live &&
            b.onVan && b.start === fl(T + 2 * H) && b.end === ce(T + 8 * H) &&
            c.live && c.end === fl(T) + 12 * H &&
            !d.onVan && d.start === fl(T) && d.end === ce(T + 5 * H) && ecShiftExactWindow([], 'g1') === null;
        }), `${name}: Driver list: From/To = exact time on this van`);
        // Show Track stays in the driver window now (Justin, 2026-12-30): the track goes on the driver window's map, its box is
        // highlighted with Exit track; Escape (or Exit track) takes it off and leaves the driver window open
        await rw.evaluate(() => {
          const t = Date.now();
          historicalTracks.g1 = [{ lat: 49.85, lng: -99.95, timestamp: t - 600000 }, { lat: 49.86, lng: -99.96, timestamp: t }];
          historicalStopEvents.g1 = [{ lat: 49.86, lng: -99.96, startTime: t - 300000, endTime: t, duration: 300 }];
          isHistoricalMode.g1 = true;
          ecTrackModeOn('g1');
        });
        assert.ok(await rw.evaluate(() => ecTrackModeIsOn() && !historicalOverlayOpen && driverModalMap._stopMarkers.length === 1), `${name}: track on the driver window map`);
        // the stops list with how long each stop was is back under the map (Justin, 2026-12-30); tapping a chip lights it up
        assert.ok(await rw.evaluate(() => document.getElementById('driverMapBox').classList.contains('ec-has-trk-stops') && document.querySelectorAll('#ecTrkStops .stop-event').length === 1 && /5m 0s/.test(document.getElementById('ecTrkStops').textContent) && !!document.querySelector('#ecTrkStops .stop-event.sev-5')), `${name}: stops list under the map`);
        assert.ok(await rw.isVisible('#ecTrkStops .stop-event'), `${name}: stops list shows`);
        await rw.click('#ecTrkStops .stop-event');
        assert.ok(await rw.evaluate(() => !!document.querySelector('#ecTrkStops .stop-event.active')), `${name}: tapped stop lit`);
        if (await rw.evaluate(() => innerWidth >= 1100)) assert.ok(await rw.isVisible('#ecTrackExit'), `${name}: Exit track shows`);
        else {
          // phones: only the map and the day summary, which has the Exit track button (Justin, 2026-12-30)
          assert.ok(await rw.evaluate(() => !document.getElementById('ecSumBox').hidden && document.getElementById('driverModal').classList.contains('ec-track-solo')), `${name}: phone: map + summary only`);
          assert.ok(!(await rw.isVisible('#routeTimeBox')) && !(await rw.isVisible('#ecTrackBox')) && await rw.isVisible('#ecSumBox .ec-sum-exit'), `${name}: phone: other boxes hidden, Exit track on the summary`);
        }
        await page.keyboard.press('Escape');
        assert.ok(await rw.evaluate(() => !document.getElementById('driverMapBox').classList.contains('ec-has-trk-stops') && !document.getElementById('ecTrkStops').offsetParent), `${name}: stops list goes with the track`);
        assert.ok(await rw.evaluate(() => !ecTrackModeIsOn() && !isHistoricalMode.g1 && activeModalDriverId === 'g1' && document.getElementById('ecTrackExit').hidden && document.getElementById('ecSumBox').hidden),
          `${name}: Escape ends the track, the driver window stays`);
        await rw.evaluate(() => { closeDriverModal(); openDriverModal('g2'); });
        assert.ok(await rw.evaluate(() => document.getElementById('ecSumBox').hidden), `${name}: another driver: no old day summary`);
        await rw.evaluate(() => closeDriverModal());
        assert.ok(await rw.evaluate(() => document.getElementById('ecHdrTools').contains(document.getElementById('ecTools')) && ecTool.where === 'main' && !ecTool.mode), `${name}: Follow + Show Routes back in the header, van picker closed`);
        assert.ok(await rw.isVisible('#ecToolRoutes'), `${name}: Follow + Show Routes show in the header again`);
        // Follow from the header: the van picker opens, a van is followed, the Follow button again ends it
        // Offline (the stand-in database goes "offline" by now): no red bar over the header any more (Justin, 2026-12-31),
        // the LIVE badge goes grey instead, and the header buttons can still be tapped (the clicks below)
        assert.ok(await rw.evaluate(() => { const b = document.getElementById('ecOfflineBanner'); b.classList.add('visible');
          return getComputedStyle(b).display === 'none' && getComputedStyle(document.querySelector('#app > header .badge .ec-live-dot')).backgroundColor === 'rgb(107, 112, 128)'; }), `${name}: offline: no red bar, LIVE grey`);
        await rw.click('#ecHdrTools [data-tool="follow"]');
        await rw.waitForSelector('#ecToolHint:not([hidden]) .ec-th-chip');
        await rw.click('#ecToolHint .ec-th-chip');
        assert.ok(await rw.evaluate(() => !!ecTool.follow && !document.getElementById('ecFollowBox').hidden), `${name}: following from the header`);
        await rw.click('#ecToolRoutes'); // Show Routes while following: following carries on
        assert.ok(await rw.evaluate(() => !!ecTool.follow && ecRmap.on), `${name}: Show Routes while following`);
        await rw.click('#ecToolRoutes');
        await rw.click('#ecHdrTools [data-tool="follow"]');
        assert.ok(await rw.evaluate(() => !ecTool.follow && document.getElementById('ecFollowBox').hidden), `${name}: Follow button again stops following`);
        assert.deepStrictEqual(errors, [], `${name}: no page errors`);
        console.log(`  ok: ${name}`);
        await ctx.close();
      }
    }
    // Driver Log (Justin, 2026-12-30): a column on the left of the map on computers, for Justin, Desirae, Celeste and Gil.
    // Everyone in the Time Clock, a day picker (today first), "2 vans · 3h 00m" under each name; tap a name = their day
    // (vans, a summary per van from its GPS track, its stops); tap a van = its track and stops on the map.
    {
      // Between midnight and 4 AM in Brandon (UTC-5 all year) "3 hours ago" is yesterday, and a shift belongs to the day
      // it started: the test browser's clock is moved to after 5 AM then (time still runs), and the data with it.
      const H = 3600000, bHour = new Date(Date.now() - 5 * H).getUTCHours(), SHIFT = bHour < 4 ? (5 - bHour) * H : 0;
      const now = Date.now() + SHIFT, inAt = now - 3 * H;
      const data = JSON.parse(JSON.stringify(DATA));
      if (SHIFT) {
        Object.values(data.developer.dispatch_dashboard.drivers).forEach((d) => { d.lastLocation.updatedAt += SHIFT; });
        Object.values(data.requests).forEach((r) => { r.created_at += SHIFT; });
      }
      data.timeclock = {
        employees: { 'kevyn@ec,com': { name: 'Kevyn Laurent', email: 'kevyn@ec.com' }, 'matt@ec,com': { name: 'Matt Ross', email: 'matt@ec.com' } },
        shifts: { 'kevyn@ec,com': { s1: { in: inAt, vehicleId: 'g2', vans: { a: { at: inAt, vehicleId: 'g1', how: 'pick' }, b: { at: now - H, vehicleId: 'g2', how: 'pick' } } } } },
        open: { 'kevyn@ec,com': 's1' }, vehicle_claims: { g2: { ek: 'kevyn@ec,com', shiftId: 's1' } }
      };
      // a track that drives, stops 6 minutes (yellow), and drives on: one point every 30 s
      const history = { calls: [], points: (from, to) => {
        const pts = [];
        for (let t = from, i = 0; t <= Math.min(to, Math.floor((Date.now() + SHIFT) / 1000)); t += 30, i++) {
          const still = i >= 20 && i < 32;
          const k = still ? 20 : i < 20 ? i : i - 12;
          pts.push({ lat: 49.84 + k * 0.001, lng: -99.95, dateunix: t, speed: still ? 0 : 48 });
        }
        return pts;
      } };
      for (const [label, w, h, framed] of [['computer', 1400, 800, false], ['computer, inside Dispatch', 1400, 800, true], ['phone', 390, 800, false], ['phone, inside Dispatch', 390, 800, true]]) {
        const name = `Driver/Vehicle Log, ${label}`;
        const { ctx, page, rw, errors } = await open(browser, { w, h, framed, data, history, shift: SHIFT });
        if (label.startsWith('phone')) {
          // Phones, on their own and inside Dispatch (Justin, 2027-01-01): one log button beside the search bar; it slides up
          // from the bottom; a day takes the sheet; once its track is on the map the sheet steps down to a strip
          await rw.waitForSelector('#ecLog.is-folded .ec-log-head', { state: 'visible' });
          // (waits up to 3 s: on a busy test machine the button can still be sliding into place)
          assert.ok(await rw.waitForFunction(() => { const l = document.querySelector('#ecLog .ec-log-head').getBoundingClientRect(), s = document.querySelector('#ecSearch .ec-search-box').getBoundingClientRect();
            return l.left >= s.right && Math.abs(l.top - s.top) < 3 && l.width < 60; }, null, { timeout: 3000 }).then(() => true, () => false), `${name}: one button beside the search bar`);
          await rw.click('#ecLogToggle');
          await rw.waitForSelector('#ecLogList .ec-log-p[data-ek="kevyn@ec,com"]', { state: 'visible' });
          await rw.waitForTimeout(900); // the slide up and the roll-out
          const sheet = await rw.evaluate(() => { const l = document.getElementById('ecLog').getBoundingClientRect(); return [l.top, l.bottom, l.left, l.height, innerHeight]; });
          assert.ok(await rw.evaluate(() => { const l = document.getElementById('ecLog').getBoundingClientRect();
            const p = document.querySelector('#ecLogList .ec-log-p').getBoundingClientRect(), v = document.querySelector('#ecLogVans .ec-log-v').getBoundingClientRect();
            return Math.abs(l.bottom - innerHeight) < 2 && l.left <= 1 && l.height > 250 && l.height < innerHeight * 0.75 && v.left >= p.right && Math.abs(v.top - p.top) < 2; }), `${name}: a sheet from the bottom, names and vans side by side ${JSON.stringify(sheet)}`);
          await rw.click('#ecLogList .ec-log-p[data-ek="kevyn@ec,com"]');
          await rw.waitForSelector('#ecLogDay .ec-log-card[data-i="1"] .ec-log-stop.sev-5');
          assert.ok(!(await rw.isVisible('#ecLogCols')), `${name}: the day takes the sheet`);
          await rw.click('#ecLogDay [data-act="all"]');
          await rw.waitForFunction(() => ecLog.drawn === 'all' && ecLog.layers.marks.length > 2);
          await rw.waitForTimeout(500); // the sheet's step down
          assert.ok(await rw.evaluate(() => document.body.classList.contains('ec-log-peek') && document.getElementById('ecLog').getBoundingClientRect().height < 140), `${name}: the sheet steps down while the track shows`);
          // the whole day's stops are the same numbered stop signs as Show Track, not dots (Justin, 2027-01-01)
          const signs = await rw.evaluate(() => ecLog.layers.marks.map((m) => { const o = (m.__args && m.__args[0]) || {}; return { stop: /^Stop /.test(String(o.title || '')), label: !!(o.label && o.label.text), sign: !!(o.icon && typeof o.icon.path === 'string') }; }));
          assert.ok(signs.some((x) => x.stop) && signs.filter((x) => x.stop).every((x) => x.label && x.sign), `${name}: whole day stops are numbered stop signs ${JSON.stringify(signs)}`);
          // the strip says what is on the map (Justin, 2027-01-01)
          assert.match(await rw.textContent('#ecLogDoing'), /Whole day on the map/, `${name}: the strip says what is on the map`);
          await rw.click('#ecLog .ec-log-dh b, #ecLog .ec-log-dh');
          assert.ok(await rw.evaluate(() => !document.body.classList.contains('ec-log-peek')), `${name}: a tap on the strip brings the sheet back`);
          // a stop from the list: the sheet steps down, the strip names the stop; back up, the list is where it was
          await rw.waitForTimeout(400); // (the sheet's way back up)
          await rw.evaluate(() => { const r = document.querySelector('#ecLogDay .ec-log-card[data-i="1"] .ec-log-stop'); r.scrollIntoView({ block: 'center' }); });
          await rw.waitForTimeout(200);
          const before = await rw.evaluate(() => document.getElementById('ecLogDay').scrollTop);
          await rw.click('#ecLogDay .ec-log-card[data-i="1"] .ec-log-stop');
          await rw.waitForFunction(() => document.body.classList.contains('ec-log-peek'));
          assert.match(await rw.textContent('#ecLogDoing'), /Stop 1 of \d+ · 6 min/, `${name}: the strip names the stop`);
          await rw.click('#ecLog .ec-log-dh h3');
          await rw.waitForTimeout(400);
          assert.ok(await rw.evaluate((b) => { const d = document.getElementById('ecLogDay'), r = document.querySelector('#ecLogDay .ec-log-card[data-i="1"] .ec-log-stop').getBoundingClientRect(), dr = d.getBoundingClientRect();
            return Math.abs(d.scrollTop - b) < 40 && r.top >= dr.top && r.bottom <= dr.bottom; }, before), `${name}: back up where it was, the stop in view`);
          // a tap on the map with the sheet up: the day steps down to its strip; with just the lists, the log closes
          assert.ok(await rw.evaluate(() => ecLogMapTap() && document.body.classList.contains('ec-log-peek')), `${name}: map tap steps the day down`);
          await rw.click('#ecLog .ec-log-dh h3');
          await rw.waitForTimeout(400); // (the sheet's way back up)
          // the little arrow is an X now; a day has a back arrow (to the lists) instead of a second X
          assert.ok(await rw.isVisible('#ecLogToggle .ec-log-xb') && !(await rw.isVisible('#ecLogToggle .ec-log-chev')) && !(await rw.isVisible('#ecLogDay .ec-log-x')), `${name}: an X, not the arrow`);
          // the handle drags the sheet: let go where you want it
          const grab = await rw.$eval('#ecLogGrab', (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 10, h: document.getElementById('ecLog').getBoundingClientRect().height }; });
          const off = framed ? await (await page.$('#rw')).boundingBox() : { x: 0, y: 0 };
          await page.mouse.move(off.x + grab.x, off.y + grab.y); await page.mouse.down();
          for (let i = 1; i <= 6; i++) await page.mouse.move(off.x + grab.x, off.y + grab.y + i * 20);
          await page.mouse.up();
          await rw.waitForTimeout(300);
          const dragged = await rw.evaluate(() => document.getElementById('ecLog').getBoundingClientRect().height);
          assert.ok(Math.abs(dragged - (grab.h - 120)) < 12 && await rw.evaluate(() => document.body.classList.contains('ec-log-sized')), `${name}: dragged to ${dragged} (was ${grab.h})`);
          await rw.click('#ecLogDay [data-act="close"]');
          assert.ok(await rw.isVisible('#ecLogCols'), `${name}: back arrow = back to the names and vans`);
          assert.ok(await rw.evaluate(() => ecLogMapTap() && ecLog.collapsed), `${name}: map tap closes the lists`);
          await rw.click('#ecLogToggle');
          await rw.waitForSelector('#ecLogCols', { state: 'visible' });
          await rw.click('#ecLogToggle .ec-log-xb');
          await rw.waitForFunction(() => ecLog.collapsed);
          assert.deepStrictEqual(errors, [], `${name}: no page errors`);
          console.log(`  ok: ${name}`);
          await ctx.close();
          continue;
        }
        if (label !== 'computer') {
          await rw.waitForTimeout(800);
          assert.ok(!(await rw.isVisible('#ecLog')), `${name}: not shown`);
          assert.deepStrictEqual(errors, [], `${name}: no page errors`);
          console.log(`  ok: ${name}`);
          await ctx.close();
          continue;
        }
        await rw.waitForSelector('#ecLog .ec-log-p[data-ek="kevyn@ec,com"] small:has-text("2 vans")', { state: 'attached' });
        assert.deepStrictEqual(await rw.$$eval('#ecLogList .ec-log-p b', (bs) => bs.map((b) => b.textContent)), ['Kevyn Laurent', 'Matt Ross'], `${name}: everyone in the Time Clock`);
        assert.match(await rw.textContent('#ecLogList .ec-log-p[data-ek="kevyn@ec,com"] small'), /2 vans\s*·\s*3h 0\dm/, `${name}: summary line`);
        assert.match(await rw.textContent('#ecLogList .ec-log-p[data-ek="matt@ec,com"] small'), /No shift/, `${name}: no shift says so`);
        assert.strictEqual(await rw.textContent('#ecLogDateMain'), 'Today', `${name}: today first`);
        // it floats between the search bar and the driver cards; the map and the cards keep the whole width (Justin, 2026-12-30)
        assert.ok(await rw.evaluate(() => { const l = document.getElementById('ecLog').getBoundingClientRect(), d = document.getElementById('driverBadges').getBoundingClientRect(),
          m = document.getElementById('mainMapWrapper').getBoundingClientRect(), s = document.querySelector('#ecSearch .ec-search-box').getBoundingClientRect();
          return l.width > 150 && l.top >= s.bottom && l.bottom <= d.top && d.left <= 14 && m.left <= 1; }), `${name}: between the search bar and the driver cards, map and cards full width`);
        assert.strictEqual(await rw.locator('#ecLogList .ec-log-av, #ecLogList .ec-log-dots').count(), 0, `${name}: names only, no initials or colour dots`);
        // it starts folded on every page load: the Driver Log button rolls the names out, and folds them away again
        assert.ok(await rw.evaluate(() => document.getElementById('ecLog').classList.contains('is-folded')), `${name}: folded when the page opens`);
        assert.ok(!(await rw.isVisible('#ecLogList')), `${name}: names hidden until opened`);
        await rw.click('#ecLogToggle');
        await rw.waitForSelector('#ecLogList .ec-log-p[data-ek="kevyn@ec,com"]', { state: 'visible' });
        await rw.click('#ecLogToggle');
        await rw.waitForFunction(() => document.getElementById('ecLog').classList.contains('is-folded'));
        await rw.click('#ecLogToggle');
        await rw.waitForSelector('#ecLogList .ec-log-p[data-ek="kevyn@ec,com"]', { state: 'visible' });
        await rw.waitForTimeout(1500); // let the roll-out finish
        await rw.click('#ecLogList .ec-log-p[data-ek="kevyn@ec,com"]');
        await rw.waitForSelector('#ecLogDay .ec-log-card[data-i="1"] .ec-log-stop.sev-5');
        assert.deepStrictEqual(await rw.$$eval('#ecLogDay .ec-log-card .ec-log-cn b', (bs) => bs.map((b) => b.textContent)), ['Van 1', 'Van 2'], `${name}: the vans, in order`);
        assert.ok(await rw.isVisible('#ecLogDay .ec-log-card[data-i="1"] .ec-log-tag.live'), `${name}: the van driven now`);
        assert.match(await rw.textContent('#ecLogDay .ec-log-card[data-i="1"] .ec-log-stop'), /6 min/, `${name}: stop and how long`);
        assert.ok(history.calls.length >= 2 && history.calls.every((d) => d === 'd1' || d === 'd2'), `${name}: one GPS read per van`);
        await rw.click('#ecLogDay .ec-log-card[data-i="1"] .ec-log-ch');
        assert.ok(await rw.evaluate(() => ecLog.drawn === 1 && ecLog.layers.lines.length > 0 && ecLog.layers.marks.length > 1), `${name}: van's track and stops on the map`);
        assert.strictEqual(await rw.getAttribute('#ecLogDay .ec-log-card[data-i="1"]', 'aria-pressed'), 'true', `${name}: van card lit`);
        await rw.click('#ecLogDay .ec-log-card[data-i="1"] .ec-log-stop');
        assert.ok(await rw.evaluate(() => !!document.querySelector('#ecLogDay .ec-log-stop.active')), `${name}: tapped stop lit`);
        await page.keyboard.press('Escape');
        assert.ok(await rw.evaluate(() => ecLog.drawn === null && ecLog.layers.lines.length === 0 && ecLog.sel === 'kevyn@ec,com'), `${name}: Escape takes the track off`);
        await rw.click('#ecLog [data-act="prev"]');
        await rw.waitForFunction(() => /Yesterday/.test(document.getElementById('ecLogDateMain').textContent) && /No shift/.test(document.getElementById('ecLogDay').textContent));
        assert.ok(await rw.isEnabled('#ecLogNext'), `${name}: can go forward again`);
        await rw.click('#ecLog [data-act="today"]');
        await rw.waitForSelector('#ecLogDay .ec-log-card');
        await page.keyboard.press('Escape');
        assert.ok(await rw.evaluate(() => ecLog.sel === null && document.getElementById('ecLogDay').hidden), `${name}: Escape closes the day`);
        // Driver/Vehicle Log (Justin, 2026-12-30): the vans in a column to the right of the names, each in its own colour
        assert.strictEqual(await rw.textContent('#ecLogToggle span'), 'Driver/Vehicle Log', `${name}: title`);
        // each column scrolls inside the panel (a long list must not run off the bottom; Justin, 2026-12-31)
        assert.ok(await rw.evaluate(() => { const box = document.getElementById('ecLog').getBoundingClientRect();
          return [...document.querySelectorAll('#ecLogCols .ec-log-list')].every((l) => getComputedStyle(l).overflowY === 'auto' && l.getBoundingClientRect().bottom <= box.bottom + 1); }), `${name}: columns scroll inside the panel`);
        assert.deepStrictEqual(await rw.$$eval('#ecLogVans .ec-log-v b', (bs) => bs.map((b) => b.textContent)), ['Van 1', 'Van 2'], `${name}: every van`);
        assert.ok(await rw.evaluate(() => { const p = document.querySelector('#ecLogList .ec-log-p').getBoundingClientRect(), v = document.querySelector('#ecLogVans .ec-log-v').getBoundingClientRect();
          return v.left >= p.right && Math.abs(v.top - p.top) < 2; }), `${name}: vans to the right of the names`);
        assert.strictEqual(await rw.$eval('#ecLogVans .ec-log-v[data-van="g1"]', (b) => getComputedStyle(b).getPropertyValue('--van').trim()), '#e8590c', `${name}: van in its own colour`);
        assert.match(await rw.textContent('#ecLogVans .ec-log-v[data-van="g2"] small'), /1 driver\s*·\s*1h 0\dm/, `${name}: van summary line`);
        await rw.click('#ecLogVans .ec-log-v[data-van="g2"]');
        await rw.waitForSelector('#ecLogDay .ec-log-card[data-i="0"] .ec-log-stop');
        assert.strictEqual(await rw.textContent('#ecLogDay h3'), 'Van 2', `${name}: the van's day`);
        assert.deepStrictEqual(await rw.$$eval('#ecLogDay .ec-log-card[data-i="0"] .ec-log-cn b', (bs) => bs.map((b) => b.textContent)), ['Kevyn Laurent'], `${name}: who drove it`);
        await rw.waitForSelector('#ecLogDay .ec-log-card[data-i="g"] .ec-log-grid .ec-log-tv:not(:has(.ec-log-skel))');
        assert.ok(await rw.isVisible('#ecLogDay .ec-log-card[data-i="g"]'), `${name}: the van's GPS for the whole day`);
        // Who's driving it now? (the driver window's picker, in today's van day)
        await rw.waitForSelector('#ecLogWhoRow:not([hidden]) #ecLogWhoSelect option', { state: 'attached' });
        assert.match(await rw.textContent('#ecLogWhoSelect'), /Kevyn Laurent \(driving it now\)/, `${name}: Who's driving in the van's day`);
        await rw.click('#ecLogDay .ec-log-card[data-i="g"] .ec-log-ch');
        assert.ok(await rw.evaluate(() => ecLog.drawn === 'g' && ecLog.layers.lines.length > 0), `${name}: whole-day track on the main map`);
        // driving with nobody clocked in on the van gets its own cards (Justin, 2026-12-30: drivers don't always pick the van)
        const un = await rw.evaluate(() => {
          const now = ecServerNow(), m = 60000, mk = (t0, mins, lat0) => { const a = []; for (let i = 0; i <= mins; i++) a.push({ lat: lat0 + i * 0.005, lng: -99.9, timestamp: t0 + i * m, speed: 40 }); return a; };
          const g = { gpsId: 'gX', from: now - 6 * 60 * m, to: now, live: true, whole: true, gps: true, color: '#123456' };
          const pts = mk(now - 300 * m, 30, 49.8).concat(mk(now - 210 * m, 30, 49.95)).concat(mk(now - 120 * m, 120, 50.2));
          ecLog.tracks[ecLogTrackKey(g)] = { raw: pts, stops: [], full: pts, at: now };
          const vd = { id: 'gX', color: '#123456', gpsDay: g, spans: [{ gpsId: 'gX', from: now - 121 * m, to: now, live: true }] };
          const list = ecLogUnSpans(vd);
          return { n: list.length, km: list.map(x => Math.round(x.km)), live: list.some(x => x.live), real: (ecLog.byVan.g2.unSpans || []).length, expect: ecLogToday() < now - 100 * m };
        });
        assert.deepStrictEqual({ n: un.n, km: un.km, live: un.live }, { n: 2, km: [17, 17], live: false }, `${name}: unassigned driving split into stretches, clocked-in time left out`);
        if (un.expect) {
          assert.ok(un.real >= 1, `${name}: the van's day finds its unassigned driving`);
          await rw.evaluate(() => ecLogRenderDetail(true));
          assert.strictEqual(await rw.textContent('#ecLogDay .ec-log-card[data-i="u0"] .ec-log-tag.un'), 'Not assigned', `${name}: Nobody clocked in card`);
          assert.ok(await rw.isVisible('#ecLogDay .ec-log-card[data-i="u0"] .ec-log-grid'), `${name}: same totals as a driver's card`);
          await rw.click('#ecLogDay .ec-log-card[data-i="u0"] .ec-log-ch');
          assert.ok(await rw.evaluate(() => ecLog.drawn === 'u0' && ecLog.layers.lines.length > 0), `${name}: unassigned stretch on the map`);
        }
        // the van list: a van nobody clocked in on whose GPS drove anyway shows "Not assigned · N km" in its own group
        const vl = await rw.evaluate(async () => {
          const vd = ecLog.byVan.g1, saved = vd.spans; vd.spans = [];
          ecLogRenderVans(false, true);
          const before = (ecLogVanUn(vd) || {}).pending === true;
          for (let i = 0; i < 80 && (ecLogVanUn(vd) || {}).pending; i++) await new Promise(r => setTimeout(r, 100));
          const u = ecLogVanUn(vd) || {};
          const txt = document.querySelector('#ecLogVans .ec-log-v[data-van="g1"] small').textContent, grp = !!document.querySelector('#ecLogVans .ec-log-div.un');
          vd.spans = saved; ecLogRenderVans(false, true);
          return { before: before, km: u.km > 0.5, txt: /^Not assigned\s*·\s*[\d.]+ km$/.test(txt), grp: grp };
        });
        assert.deepStrictEqual(vl, { before: true, km: true, txt: true, grp: true }, `${name}: van list shows a van driven with nobody clocked in`);
        await rw.click('#ecLogDay .ec-log-card[data-i="0"] .ec-log-jump');
        assert.ok(await rw.evaluate(() => ecLog.kind === 'p' && ecLog.sel === 'kevyn@ec,com' && !document.querySelector('#ecLogDay #ecLogWhoRow:not([hidden])')), `${name}: driver's day from the van's card`);
        // a van tapped on the map opens its day in the log; a bottom button just finds the van (no driver window)
        await rw.evaluate(() => ecLogTakeVanTap('g1'));
        assert.ok(await rw.evaluate(() => ecLog.kind === 'v' && ecLog.sel === 'g1'), `${name}: map van tap opens its day`);
        await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
        await rw.evaluate(() => { window.__found = null; const real = showDriverLocation; window.showDriverLocation = (id) => { window.__found = id; real(id); }; });
        await rw.click('#driverBadges .driver-badge[data-driver-id="g2"]');
        assert.ok(await rw.evaluate(() => !activeModalDriverId && window.__found === 'g2'), `${name}: bottom button finds the van`);
        // holding a bottom button: Who's driving on top, then ETA to (Justin, 2026-12-30)
        const bb = await rw.$eval('#driverBadges .driver-badge[data-driver-id="g2"]', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, top: r.top }; });
        await page.mouse.move(bb.x, bb.y); await page.mouse.down(); await rw.waitForTimeout(800); await page.mouse.up();
        await rw.waitForSelector('.ec-eta-menu #ecMenuWhoRow:not([hidden]) #ecMenuWhoSelect option', { state: 'attached' });
        assert.match(await rw.textContent('#ecMenuWhoSelect'), /Kevyn Laurent \(driving it now\)/, `${name}: hold menu has Who's driving`);
        assert.ok(await rw.evaluate((top) => { const m = document.querySelector('.ec-eta-menu').getBoundingClientRect(); return m.bottom <= top && /ETA to/i.test(document.querySelector('.ec-eta-menu').textContent); }, bb.top), `${name}: hold menu above the button, with ETA to`);
        await page.keyboard.press('Escape');
        assert.ok(await rw.evaluate(() => !document.querySelector('.ec-eta-menu') && ecTc.driverId === null), `${name}: hold menu closes`);
        // the ETA: twice as big above the button, and under the van's icon on the map until it runs out (Justin, 2026-12-31)
        await rw.evaluate(() => { const all = ecEtaLoad(); all.g2 = { text: '12 Min - 6.4 KM', at: Date.now() }; ecEtaSave(all); ecEtaSyncLabels(); });
        assert.ok(await rw.evaluate(() => { const b = document.querySelector('#driverBadges .driver-badge[data-driver-id="g2"]'), l = b && b.querySelector('.ec-badge-eta');
          if (!l) return false; const r = l.getBoundingClientRect(), br = b.getBoundingClientRect();
          return Math.abs(r.width - br.width) < 1.5 && r.bottom <= br.top + 0.5 && parseFloat(getComputedStyle(l).fontSize) <= 12; }), `${name}: small ETA above the button, exactly its width`);
        assert.ok(await rw.evaluate(() => driverMarkers.g2._etaKey === 'e:12 Min - 6.4 KM' && /font-size="26"[^>]*>12 Min - 6\.4 KM</.test(decodeURIComponent(getDriverIcon('Van 2', '#fff', null, 'online', null, 'g2', true).url))
          && !/12 Min/.test(decodeURIComponent(getDriverIcon('Van 2', '#fff', null, 'online', null, 'g2').url))), `${name}: ETA under the van on the main map only`);
        await rw.evaluate(() => { const all = ecEtaLoad(); delete all.g2; ecEtaSave(all); ecEtaSyncLabels(); });
        assert.ok(await rw.evaluate(() => driverMarkers.g2._etaKey === '' && !document.querySelector('.ec-badge-eta')), `${name}: ETA goes away`);
        // the ETA shows 2 minutes from when it was asked, never stretched (by Follow or another tab; Justin, 2026-12-30)
        assert.ok(await rw.evaluate(() => { const all = ecEtaLoad(); all.g2 = { text: '5 Min - 2 KM', asked: Date.now() - 125000, at: Date.now() }; ecEtaSave(all);
          const left = ecEtaSweep(); return EC_ETA_DISPLAY_MS === 120000 && left === 0 && !ecEtaLoad().g2 && !document.querySelector('.ec-badge-eta'); }), `${name}: ETA gone 2 minutes after it was asked`);
        // a "mousemove" where the mouse didn't move doesn't keep the app from sleeping
        assert.ok(await rw.evaluate(() => { const ev = () => new MouseEvent('mousemove', { screenX: 7, screenY: 7 }); document.dispatchEvent(ev());
          ecLastInteractionAt = Date.now() - 60000; document.dispatchEvent(ev()); const still = Date.now() - ecLastInteractionAt >= 59000; ecLastInteractionAt = Date.now(); return still; }), `${name}: a still mouse doesn't stop the sleep`);
        // a van given outside the shift's van history still shows on the driver's and the van's buttons (today):
        // by its RouteWatcher nickname, or by the Time Clock's claim (Justin, 2026-12-31: "regardless of how it was picked")
        const extra = await rw.evaluate(() => {
          const now = ecServerNow(), day = ecLogDayOf(ecLogToday());
          const rows = (ecLog.data || []).concat([{ ek: 'matt@ec,com', shift: { id: 'm1', in: now - 2 * 3600000 } }]);
          const build = () => { const byEk = {}; ecLog.people.forEach(p => { byEk[p.ek] = ecLogPersonDay(p.ek, rows.filter(r => r.ek === p.ek).map(r => r.shift), day); }); ecLogAddUnrecorded(byEk, rows, day); return byEk; };
          const nick = driverNicknames.g1, claims = ecInUse.claims;
          driverNicknames.g1 = 'Matt';
          const a = build(), m = a['matt@ec,com'], sp = m.spans[0] || {};
          const kevynG1End = Math.max(...a['kevyn@ec,com'].spans.filter(x => x.gpsId === 'g1').map(x => x.to));
          const byNick = { vans: m.vans, gps: sp.gpsId, src: sp.src, live: sp.live, fromOk: Math.abs(sp.from - kevynG1End) < 1000, vanDrivers: ecLogVanDays(a).g1.drivers };
          driverNicknames.g1 = nick;
          ecInUse.claims = Object.assign({}, claims, { g1: { ek: 'matt@ec,com', shiftId: 'm1', at: now - 1800000 } });
          const b = build(), sp2 = b['matt@ec,com'].spans[0] || {};
          ecInUse.claims = claims;
          return { byNick, claim: { gps: sp2.gpsId, src: sp2.src, fromOk: Math.abs(sp2.from - (now - 1800000)) < 1000 } };
        });
        assert.deepStrictEqual(extra.byNick, { vans: 1, gps: 'g1', src: 'nick', live: true, fromOk: true, vanDrivers: 2 }, `${name}: van given by nickname counts for the driver and the van`);
        assert.deepStrictEqual(extra.claim, { gps: 'g1', src: 'claim', fromOk: true }, `${name}: van held by a Time Clock claim counts`);
        // "No vehicle" set by an admin after the punch out doesn't erase the van that was picked (Justin's van 10, 2026-12-30)
        assert.ok(await rw.evaluate(() => { const h = 3600000, t0 = ecLogToday() + 7 * h;
          const sh = { in: t0, out: t0 + 6 * h, vehicleId: null, vans: { a: { at: t0, vehicleId: 'g1', how: 'pick' }, b: { at: t0 + 7 * h, how: 'admin' } } };
          const sp = ecWhoShiftSpans(sh, 'g1', t0 + 10 * h);
          const fixed = ecWhoShiftSpans(Object.assign({}, sh, { vans: Object.assign({}, sh.vans, { c: { at: t0 + 8 * h, how: 'admin', vehicleId: 'g2' } }) }), 'g2', t0 + 10 * h);
          const pd = ecLogPersonDay('matt@ec,com', [sh], ecLogDayOf(ecLogToday()));
          return sp.length === 1 && sp[0].from === t0 && sp[0].to === t0 + 6 * h && fixed.length === 1 && fixed[0].to === t0 + 6 * h && pd.vans === 1 && pd.spans[0].cleared === t0 + 7 * h; }), `${name}: van picked still shows after "No vehicle" set after punch out`);
        // a driver with no van saved at all: the van is found from the GPS by itself (nothing to tap)
        const match = await rw.evaluate(() => {
          const now = ecServerNow(), day = ecLogDayOf(ecLogToday()), m = 60000;
          const rows = (ecLog.data || []).concat([{ ek: 'matt@ec,com', shift: { id: 'm1', in: now - 120 * m } }]);
          const byEk = {}; ecLog.people.forEach(p => { byEk[p.ek] = ecLogPersonDay(p.ek, rows.filter(r => r.ek === p.ek).map(r => r.shift), day); });
          const key = id => ecLogTrackKey({ gpsId: id, from: day.start, to: now, live: true });
          const saved = Object.assign({}, ecLog.tracks);
          const moving = []; for (let i = 0; i <= 10; i++) moving.push({ lat: 49.8 + i * 0.005, lng: -99.95, timestamp: now - 50 * m + i * 4 * m, speed: 40 });
          ecLog.tracks[key('g1')] = { raw: moving, stops: [], at: now };
          ecLog.tracks[key('g2')] = { raw: [{ lat: 49.8, lng: -99.9, timestamp: now - 60 * m }, { lat: 49.8, lng: -99.9, timestamp: now - m }], stops: [], at: now };
          ecLogAddGpsMatches(byEk, day);
          const sp = byEk['matt@ec,com'].spans[0] || {};
          ecLog.tracks = saved;
          return { gps: sp.gpsId, src: sp.src, live: sp.live, km: Math.round(sp.km), vans: byEk['matt@ec,com'].vans };
        });
        assert.deepStrictEqual(match, { gps: 'g1', src: 'gps', live: true, km: 6, vans: 1 }, `${name}: van found from the GPS for a driver with none saved`);
        // punch in with no van: the van nicknamed for them goes into the Time Clock by itself (3 minutes later)
        const auto = await rw.evaluate(async () => {
          const now = ecServerNow(), base = 'timeclock/shifts/matt@ec,com/m2';
          __fakeDb.put(base, { in: now - 4 * 60000 }); __fakeDb.put('timeclock/open/matt@ec,com', 'm2');
          const nick = driverNicknames.g1, NP = 'developer/dispatch_dashboard/driver_nicknames/g1'; __fakeDb.put(NP, 'Matt'); driverNicknames.g1 = 'Matt';
          const claim = __fakeDb.get('timeclock/vehicle_claims/g1'); __fakeDb.put('timeclock/vehicle_claims/g1', null); delete ecInUse.claims.g1;
          ecInUse.readable = true;
          await ecAutoPickRun();
          const sh = __fakeDb.get(base);
          const again = JSON.stringify(sh.vans); ecAutoPick.tried = {}; await ecAutoPickRun(); // a second page: nothing more
          const out = { vehicleId: sh.vehicleId, how: Object.values(sh.vans || {}).map(v => v.how + ':' + v.vehicleId).join(','), claim: (__fakeDb.get('timeclock/vehicle_claims/g1') || {}).shiftId, once: JSON.stringify(__fakeDb.get(base).vans) === again };
          driverNicknames.g1 = nick; __fakeDb.put(NP, nick); __fakeDb.put('timeclock/vehicle_claims/g1', claim); __fakeDb.put(base, null); __fakeDb.put('timeclock/open/matt@ec,com', null);
          return out;
        });
        assert.deepStrictEqual(auto, { vehicleId: 'g1', how: 'admin:g1', claim: 'm2', once: true }, `${name}: nicknamed van saved in the Time Clock at punch in`);
        // a stale Who's driving list never writes "No vehicle" onto a shift that has punched out
        const stale = await rw.evaluate(async () => {
          const base = 'timeclock/shifts/matt@ec,com/m3', now = ecServerNow();
          __fakeDb.put(base, { in: now - 3600000, out: now - 60000, vehicleId: 'g1', vans: { a: { at: now - 3600000, vehicleId: 'g1', how: 'pick' } } });
          await ecTcTakeOff('g1', { ek: 'matt@ec,com', shift: { id: 'm3', in: now - 3600000, vehicleId: 'g1' } }, {});
          const sh = __fakeDb.get(base); __fakeDb.put(base, null);
          return sh.vehicleId === 'g1' && Object.keys(sh.vans).length === 1;
        });
        assert.ok(stale, `${name}: no "No vehicle" written after a punch out`);
        // a shift counts on the day it started, whole (Justin, 2026-12-30: Tue 6:01 PM - 12:02 AM showed on Wed as 12:00 - 12:02 AM)
        const night = await rw.evaluate(() => {
          const today = ecLogDayOf(ecLogToday()), yday = ecLogDayOf(ecDayBounds(today.start - 12 * 3600000).start), m = 60000;
          const sh = { id: 'n1', in: today.start - 6 * 60 * m + m, out: today.start + 2 * m, vehicleId: 'g1' };
          const t = ecLogPersonDay('matt@ec,com', [sh], today), y = ecLogPersonDay('matt@ec,com', [sh], yday);
          return { today: t.shifts.length + '/' + t.spans.length, from: y.shifts[0].from === sh.in, to: y.shifts[0].to === sh.out, spanTo: y.spans[0].to === sh.out, cut: y.spans[0].cutEnd, mins: Math.round(y.clockMs / m) };
        });
        assert.deepStrictEqual(night, { today: '0/0', from: true, to: true, spanTo: true, cut: false, mins: 361 }, `${name}: a night shift shows whole on the day it started, not the next day`);
        // a van still claimed after its driver punched out (van 24 said Jack, Parked): freed by itself after two looks a
        // minute apart; and Who's driving offers "No driver" for a van nobody on the clock has but still carries a name
        const left = await rw.evaluate(async () => {
          const now = ecServerNow(), CP = 'timeclock/vehicle_claims/g1', NP = 'developer/dispatch_dashboard/driver_nicknames/g1';
          const claim0 = __fakeDb.get(CP), nick0 = driverNicknames.g1;
          const old = { ek: 'matt@ec,com', shiftId: 'gone', name: 'Matt Ross', nickname: 'Matt', at: now - 10 * 60000 };
          __fakeDb.put(CP, old); __fakeDb.put(NP, 'Matt'); driverNicknames.g1 = 'Matt';
          ecAutoPick.busy = false; await ecAutoPickRun();
          const first = !!__fakeDb.get(CP);
          await ecAutoPickRun();
          const out = { first: first, claim: __fakeDb.get(CP), nick: __fakeDb.get(NP) };
          // Who's driving: "No driver" with nobody on the clock holding it
          __fakeDb.put(NP, 'Jack'); driverNicknames.g1 = 'Jack';
          ecTc.host = 'modal'; ecTc.driverId = 'g1'; ecTc.people = []; ecTc.claims = {}; ecTc.busy = false;
          ecTcRender();
          const sel = document.getElementById('tcDriverSelect');
          out.opt = (Array.from(sel.options).find(o => o.value === EC_TC_NONE) || {}).textContent || '';
          out.enabled = !sel.disabled;
          const conf = window.confirm; window.confirm = () => true;
          await ecTcClearLeftover();
          window.confirm = conf;
          out.cleared = __fakeDb.get(NP);
          ecTc.driverId = null; driverNicknames.g1 = nick0; __fakeDb.put(NP, nick0 === undefined ? null : nick0); __fakeDb.put(CP, claim0 === undefined ? null : claim0);
          return out;
        });
        assert.deepStrictEqual(left, { first: true, claim: null, nick: null, opt: 'No driver (take Jack off)', enabled: true, cleared: null }, `${name}: left-behind claim freed by itself; No driver for a leftover name`);
        // while following a van, its ETA keeps up with each GPS point, measured along the road (no new Google call)
        // and only asks Google again when the van leaves that road, at most once every 5 minutes (Justin, 2026-12-31)
        const live = await rw.evaluate(() => {
          const calls = []; const real = ecEtaComputeRoute;
          window.ecEtaComputeRoute = (o, d) => { calls.push(o); return new Promise(() => {}); };
          const goal = { lat: 49.9, lng: -99.95, kind: 'point', name: 'Shop', radius: 200 };
          const all = ecEtaLoad(); all.g2 = { at: Date.now(), text: '12 Min - 11 KM', goal }; ecEtaSave(all);
          ecEtaKeepRoute('g2', goal, { ms: 12 * 60000, m: 11120, path: [{ lat: 49.8, lng: -99.95 }, { lat: 49.9, lng: -99.95 }] }, 49.8, -99.95);
          const keep = drivers.g2.lastLocation;
          drivers.g2.lastLocation = Object.assign({}, keep, { lat: 49.85, lng: -99.95 });
          ecEtaFollowTick('g2');
          const half = ecEtaLoad().g2.text, tag = driverMarkers.g2._etaKey;
          drivers.g2.lastLocation = Object.assign({}, keep, { lat: 49.85, lng: -99.9 }); ecEtaFollowTick('g2');
          drivers.g2.lastLocation = Object.assign({}, keep, { lat: 49.86, lng: -99.9 }); ecEtaFollowTick('g2');
          drivers.g2.lastLocation = keep;
          window.ecEtaComputeRoute = real;
          const a2 = ecEtaLoad(); delete a2.g2; ecEtaSave(a2); delete ecEtaRoutes.g2; ecEtaSyncLabels();
          return { half, tag, calls: calls.length };
        });
        assert.strictEqual(live.half, '6 Min - 5.6 KM', `${name}: live ETA along the road while following`);
        assert.strictEqual(live.tag, 'e:To Shop · 6 Min · 5.6 KM', `${name}: live ETA under the van, naming its point`);
        // following: the Following box sits in the top right corner of the map (not over the log's day panel), and it and
        // the Follow button glow while it's on (Justin, 2026-12-30)
        const fol = await rw.evaluate(() => { ecToolFollow('g2'); const b = document.getElementById('ecFollowBox').getBoundingClientRect(), w = document.getElementById('mainMapWrapper').getBoundingClientRect();
          const out = { right: Math.abs(w.right - 12 - b.right) < 2, top: Math.abs(w.top + 12 - b.top) < 2, glow: getComputedStyle(document.getElementById('ecFollowBox')).animationName, btn: getComputedStyle(document.querySelector('.ec-tool[data-tool="follow"]')).animationName };
          ecToolFollowStop(); return out; });
        assert.deepStrictEqual(fol, { right: true, top: true, glow: 'ecFollowGlow', btn: 'ecFollowBtnGlow' }, `${name}: Following box top right, glowing`);
        assert.strictEqual(live.calls, 1, `${name}: off the road = one new route, not one per GPS point`);
        // a map click folds the log only when no driver or van day is open in it (Justin, 2026-12-31)
        await rw.evaluate(() => { if (ecLog.collapsed) ecLogSetCollapsed(false, false); });
        await rw.click('#ecLogVans .ec-log-v[data-van="g2"]');
        assert.ok(await rw.evaluate(() => !ecLogMapTap() && !ecLog.collapsed && ecLog.sel === 'g2'), `${name}: map click keeps an open day`);
        await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
        assert.ok(await rw.evaluate(() => ecLog.sel === null && !ecLog.collapsed && ecLogMapTap() && ecLog.collapsed), `${name}: map click folds the log`);
        // the gaps between the log's buttons (and between its two columns) aren't map: scrolling there never zooms the map
        await rw.evaluate(() => ecLogSetCollapsed(false, false));
        await rw.waitForTimeout(700);
        assert.ok(await rw.evaluate(() => { const [p, v] = document.querySelectorAll('#ecLog .ec-log-cols .ec-log-list'); const a = v.children[0].getBoundingClientRect(), b = v.children[1].getBoundingClientRect(), pa = p.children[0].getBoundingClientRect();
          const at = (x, y) => { const el = document.elementFromPoint(x, y); return !!el && !!el.closest('#ecLog'); };
          return b.top > a.bottom && at(b.left + 20, (a.bottom + b.top) / 2) && at((pa.right + a.left) / 2, a.top + 10); }), `${name}: gaps between the log's buttons aren't map`);
        // a GPS history call that failed isn't asked again straight away (it used to be, over and over)
        let failed = 0;
        const failing = (r) => { failed++; r.fulfill({ status: 500, body: '' }); };
        await page.route(/cloudfunctions\.net\/pajApi\?action=history/, failing);
        await rw.evaluate(() => { ecLog.tracks = {}; });
        await rw.click('#ecLogVans .ec-log-v[data-van="g1"]');
        await rw.waitForTimeout(1500);
        await page.unroute(/cloudfunctions\.net\/pajApi\?action=history/, failing);
        assert.ok(failed >= 1 && failed <= 4, `${name}: a failed GPS history isn't asked for again and again (${failed} calls)`);
        assert.ok(await rw.isVisible('#ecLogDay [data-act="retrack"]'), `${name}: "Try again" shows instead`);
        await rw.evaluate(() => ecLogClose());
        assert.deepStrictEqual(errors, [], `${name}: no page errors`);
        console.log(`  ok: ${name}`);
        await ctx.close();
      }
      // someone who isn't Justin, Desirae, Celeste or Gil never sees it (they can't sign in either, but the column checks too)
      assert.ok(PAGE.includes("const EC_LOG_EMAILS = ['justin@ec.com', 'desirae@ec.com', 'celeste@ec.com', 'gil@ec.com'];"), 'Driver Log: only the four admins');
    }
    // The day's planned route on "Whole day on the map" (Justin, 2026-12-31): the Route Planner save made the night before
    // the driver's punch in (plus daytime edits that keep one of its stops), drawn like the tool bar's Show Routes.
    // Past days only, so the check doesn't depend on the time of day.
    {
      const data = JSON.parse(JSON.stringify(DATA));
      data.timeclock = { employees: { 'kevyn@ec,com': { name: 'Kevyn Laurent', email: 'kevyn@ec.com' }, 'matt@ec,com': { name: 'Matt Ross', email: 'matt@ec.com' } }, shifts: {}, open: {}, vehicle_claims: {} };
      const history = { calls: [], points: (from, to) => { const pts = []; for (let t = from, i = 0; t <= to && i < 40; t += 30, i++) pts.push({ lat: 49.84 + i * 0.001, lng: -99.95, dateunix: t, speed: 40 }); return pts; } };
      const name = 'Driver Log, planned route';
      const { ctx, rw, errors } = await open(browser, { w: 1400, h: 800, data, history });
      await rw.waitForFunction(() => ecLog.on);
      await rw.evaluate(() => ecLogSetCollapsed(false, false));
      const days = await rw.evaluate(() => {
        const H = 3600000, D = ecDayBounds(ecLogToday() - 3 * 86400000 + 12 * H).start, D3 = ecDayBounds(D - 12 * H).start;
        const stop = (n, lat) => ({ name: 'Customer ' + n, lat: lat, lng: -99.95, city: 'Brandon' });
        const save = (t, ids, extra) => ({ timestamp: t, stops: Object.fromEntries(ids.map((id, i) => [id, stop(id, 49.85 + i * 0.01)])), order: ids, ...extra });
        __fakeDb.put('timeclock/shifts/kevyn@ec,com', {
          p1: { in: D + 8 * H, out: D + 16 * H, vehicleId: 'g1', vans: { a: { at: D + 8 * H, vehicleId: 'g1', how: 'pick' } } },
          p3: { in: D3 + 8 * H, out: D3 + 16 * H, vehicleId: 'g1', vans: { a: { at: D3 + 8 * H, vehicleId: 'g1', how: 'pick' } } } });
        __fakeDb.put('timeclock/shifts/matt@ec,com', { m1: { in: D + 9 * H, out: D + 15 * H, vehicleId: 'g2', vans: { a: { at: D + 9 * H, vehicleId: 'g2', how: 'pick' } } } });
        __fakeDb.put('developer/route_planner/route_history/kevyn', {
          [D3 - 50 * H]: save(D3 - 50 * H, ['o1']),              // an old route: D3 had none made for it
          [D - 2 * H]: save(D - 2 * H, ['a1', 'a2', 'a3']),       // 10 PM the night before
          [D + 11 * H]: save(D + 11 * H, ['a1', 'a2', 'a4', 'a5']), // edited during the day (keeps a1, a2)
          [D + 14 * H]: save(D + 14 * H, ['t1', 't2']),           // tomorrow's route, made before punch out: not this day's
          [D + 21 * H]: save(D + 21 * H, ['n1'])                  // after punch out
        });
        return { D: D, D3: D3 };
      });
      const openDay = async (day, ek) => {
        await rw.evaluate((d) => ecLogSetDay(d), day);
        await rw.waitForFunction(([d, e]) => ecLog.day === d && !document.getElementById('ecLog').classList.contains('is-loading') && ecLog.byEk[e] && ecLog.byEk[e].shifts.length > 0, [day, ek]);
        await rw.evaluate((e) => ecLogOpen(e, 'p', true), ek);
        await rw.waitForSelector('#ecLogDay [data-act="all"]');
      };
      // Kevyn, 3 days ago: the night-before save, edited during the day
      await openDay(days.D, 'kevyn@ec,com');
      await rw.click('#ecLogDay [data-act="all"]');
      await rw.waitForSelector('#ecLogPlan:not([hidden]) .ec-log-plan:has-text("Planned route")');
      assert.match(await rw.textContent('#ecLogPlan'), /Planned route · 4 stops · saved .*edited during the day/, `${name}: the day's route, edited during the day`);
      const pins = await rw.evaluate(() => ecLog.layers.plan.map(m => { const o = m.__args[0]; return { t: o.label.text, c: o.icon.fillColor, cls: /ec-rt-label/.test(o.label.className) }; }));
      assert.deepStrictEqual(pins.map(p => p.t), ['1. Customer a1', '2. Customer a2', '3. Customer a4', '4. Customer a5'], `${name}: its stops, numbered`);
      assert.ok(pins.every(p => p.c === '#e8590c' && p.cls), `${name}: Show Routes look, in the colour of the van driven`);
      await rw.click('#ecLogDay [data-act="clear"]');
      assert.ok(await rw.evaluate(() => ecLog.layers.plan.length === 0 && document.getElementById('ecLogPlan').hidden), `${name}: Clear map takes the route off`);
      // a van's whole day: the route of each person who drove it, in that driver's colour on the van's day
      await rw.evaluate(() => ecLogOpen('g1', 'v', true));
      await rw.waitForSelector('#ecLogDay [data-act="all"]:not([disabled])');
      await rw.click('#ecLogDay [data-act="all"]');
      await rw.waitForSelector('#ecLogPlan .ec-log-plan[data-ek="kevyn@ec,com"]:has-text("Planned route")');
      assert.match(await rw.textContent('#ecLogPlan .ec-log-plan[data-ek="kevyn@ec,com"]'), /^Kevyn: Planned route · 4 stops/, `${name}: van's day names whose route`);
      const vanPins = await rw.evaluate(() => ecLog.layers.plan.map(m => m.__args[0].icon.fillColor));
      assert.deepStrictEqual(vanPins, Array(4).fill(await rw.evaluate(() => ecLog.byVan.g1.spans[0].color)), `${name}: van's day pins in the driver's colour`);
      await rw.click('#ecLogDay [data-act="clear"]');
      // a day with no route made for it: says so, draws nothing until "Show it anyway"
      await openDay(days.D3, 'kevyn@ec,com');
      await rw.click('#ecLogDay [data-act="all"]');
      await rw.waitForSelector('#ecLogPlan .ec-log-plan.warn');
      assert.match(await rw.textContent('#ecLogPlan'), /No route made for this day/, `${name}: an older route isn't passed off as the day's`);
      assert.strictEqual(await rw.evaluate(() => ecLog.layers.plan.length), 0, `${name}: nothing drawn for it`);
      await rw.click('#ecLogPlan [data-act="planshow"]');
      await rw.waitForFunction(() => ecLog.layers.plan.length === 1);
      assert.match(await rw.textContent('#ecLogPlan'), /not made the night before/, `${name}: shown anyway, marked`);
      // no route at all in Route Planner
      await openDay(days.D, 'matt@ec,com');
      await rw.click('#ecLogDay [data-act="all"]');
      await rw.waitForSelector('#ecLogPlan .ec-log-plan.none');
      assert.match(await rw.textContent('#ecLogPlan'), /No route saved in Route Planner for Matt/, `${name}: says when there's no route`);
      assert.deepStrictEqual(errors, [], `${name}: no page errors`);
      console.log(`  ok: ${name}`);
      await ctx.close();
    }
    // Fixes from the 2026-12-31 code audit
    {
      const name = 'audit fixes, computer';
      const H = 3600000, bHour = new Date(Date.now() - 5 * H).getUTCHours(), SHIFT = bHour < 4 ? (5 - bHour) * H : 0;
      const now = Date.now() + SHIFT, day = 24 * H;
      const data = JSON.parse(JSON.stringify(DATA));
      Object.values(data.developer.dispatch_dashboard.drivers).forEach((d) => { d.lastLocation.updatedAt += SHIFT; });
      data.timeclock = {
        employees: { 'kevyn@ec,com': { name: 'Kevyn Laurent', email: 'kevyn@ec.com' } },
        // yesterday Kevyn drove Van 1 (g1) from 3 hours before now to 1 hour before now
        shifts: { 'kevyn@ec,com': { y1: { in: now - day - 3 * H, out: now - day - H, vehicleId: 'g1', vans: { a: { at: now - day - 3 * H, vehicleId: 'g1', how: 'pick' } } } } },
        open: {}, vehicle_claims: {}
      };
      const { ctx, rw, errors } = await open(browser, { w: 1400, h: 800, framed: false, data, shift: SHIFT });
      // Voice "show Van 1's track yesterday": the punch in lookup used a list made inside an if, so it stopped with an error
      const said = await rw.evaluate(async (d) => (await ecVoiceShowTrack('g1', '', null, { day: ecServerNow() - d })).text, day);
      assert.match(said, /Kevyn's .* punch in yesterday|Showing .*track/, `${name}: voice track for yesterday answers (${said})`);
      assert.ok(await rw.evaluate(() => ecShift.ek === 'kevyn@ec,com'), `${name}: yesterday's driver picked`);
      // "Updated 25 min ago" uses the server's clock, not this computer's (a computer an hour fast showed "1 h ago")
      const ago = await rw.evaluate(() => { const was = ecServerTimeOffsetMs; ecServerTimeOffsetMs = -3600000; const t = ecAgoText(ecServerNow() - 25 * 60000); ecServerTimeOffsetMs = was; return t; });
      assert.strictEqual(ago, '25 min ago', `${name}: GPS age by the server's clock`);
      // The map view is saved where the live rules allow it (users/{uid}/... is refused there)
      await rw.evaluate(() => { const l = (window.__mapsListeners || []).filter((x) => x.o === map && x.ev === 'idle'); l.forEach((x) => x.fn()); });
      await rw.waitForTimeout(1800);
      const saved = await rw.evaluate(() => ({ now: __fakeDb.get('developer/dispatch_dashboard/user_prefs/u1/map_view'), old: __fakeDb.get('users/u1/dispatch_dashboard/map_view') }));
      assert.ok(saved.now && 'zoom' in saved.now && saved.old === null, `${name}: map view saved in user_prefs ${JSON.stringify(saved)}`);
      assert.deepStrictEqual(errors, [], `${name}: no page errors`);
      console.log(`  ok: ${name}`);
      await ctx.close();
    }
    {
      // Savings (Justin, 2027-01-02: "do them all"): GPS asked for only as fast as Online vans need, once a minute with none
      // Online; Dispatch's Map tab opened in the background asks for no GPS until it is shown, and
      // stops asking the moment it is left; the Driver/Vehicle Log asks only for new points on a second look at a live track
      const name = 'savings';
      const calls = [];
      const history = { calls: [], urls: [], points: (from, to) => { const p = []; for (let t = from; t <= to; t += 60) p.push({ lat: 49.84, lng: -99.95, dateunix: t, speed: 0 }); return p; } };
      const { ctx, page, rw, errors } = await open(browser, { w: 1400, h: 800, framed: true, bg: true, calls, history });
      await rw.waitForTimeout(1500);
      // the map is still built at once (Justin, 2027-01-02: keep Map instant); only the GPS asking waits
      await rw.waitForFunction(() => !!map && mapInitialized, null, { timeout: 5000 });
      assert.strictEqual(calls.filter((u) => /pollNow/.test(u)).length, 0, `${name}: no GPS asking while not showing`);
      await page.evaluate(() => document.getElementById('rw').contentWindow.postMessage({ type: 'ec-wake' }, '*'));
      await rw.waitForTimeout(500);
      const polled = calls.filter((u) => /pollNow/.test(u)).length;
      assert.ok(polled >= 1, `${name}: GPS asked for as soon as Map shows (${polled})`);
      await page.evaluate(() => document.getElementById('rw').contentWindow.postMessage({ type: 'ec-away' }, '*'));
      await rw.waitForTimeout(300);
      assert.ok(await rw.evaluate(() => ecIsIdle() && window.ecFrameAway), `${name}: Map tab left = asleep at once`);
      const before = calls.filter((u) => /pollNow/.test(u)).length;
      await rw.evaluate(() => { ecLastPollAt = 0; ecPollTick(); });
      assert.strictEqual(calls.filter((u) => /pollNow/.test(u)).length, before, `${name}: no GPS asking after Map tab left`);
      await page.evaluate(() => document.getElementById('rw').contentWindow.postMessage({ type: 'ec-wake' }, '*'));
      await rw.waitForTimeout(300);
      // pace: the default 15 s while a van is Online; once a minute when none is
      const pace = await rw.evaluate(() => {
        const a = ecFastestGpsIntervalMs();
        const keep = JSON.stringify(ecRawDrivers);
        Object.values(ecRawDrivers).forEach((d) => { d.lastLocation.updatedAt = ecServerNow() - 3 * 3600000; delete d.connectionStatus; });
        Object.keys(deviceStatuses).forEach((k) => delete deviceStatuses[k]);
        const b = ecFastestGpsIntervalMs();
        ecRawDrivers = JSON.parse(keep);
        return [a, b];
      });
      assert.deepStrictEqual(pace, [15000, 60000], `${name}: GPS pace ${pace}`);
      // a live track read twice: the second read asks only for the last few minutes
      const urls = await rw.evaluate(async () => {
        const sp = { gpsId: 'g1', from: ecServerNow() - 4 * 3600000, live: true, gps: true };
        const t1 = await ecLogFetchTrack(sp, null);
        const t2 = await ecLogFetchTrack(sp, t1);
        return { n1: t1.raw.length, n2: t2.raw.length, first: t1.raw[0].timestamp === t2.raw[0].timestamp };
      });
      const starts = history.urls.map((q) => Number(new URLSearchParams(q).get('dateStart')));
      assert.ok(starts.length === 2 && starts[1] - starts[0] > 3.8 * 3600, `${name}: second look asks from the last point ${JSON.stringify(starts)}`);
      assert.ok(urls.first && urls.n2 >= urls.n1, `${name}: the whole track is kept ${JSON.stringify(urls)}`);
      assert.deepStrictEqual(errors, [], `${name}: no page errors`);
      console.log(`  ok: ${name}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  console.log('Route Watcher checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
