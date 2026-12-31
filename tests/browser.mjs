// Optional local browser regression. Use an existing Playwright installation, no server or network.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { createSeedMemoryState } from '../public/js/memory-graph.js';
import { AIRuntime } from '../public/js/ai-runtime.js';
import { A2UIEngine } from '../public/js/a2ui-engine.js';

const cliModule = resolve(dirname(process.execPath), 'node_modules/@playwright/cli/node_modules/playwright');
const { chromium } = createRequire(import.meta.url)(process.env.LOOM_PLAYWRIGHT || (existsSync(cliModule) ? cliModule : 'playwright'));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
const errors = [];
page.on('pageerror', e => { errors.push(e.message); console.error(e); });
page.on('console', m => { if (m.type() === 'error') console.error(m.text()); });
page.setDefaultTimeout(8000);
let backendState, writes = 0;
await page.route('**/*', route => {
  const url = new URL(route.request().url());
  const local = url.origin === 'http://127.0.0.1:4288';
  if (local && url.pathname === '/api/state') {
    if (route.request().method() === 'POST') {
      backendState = route.request().postDataJSON();
      writes++;
    }
    return route.fulfill({ json: { ok: true, exists: true, state: backendState } });
  }
  if (!local && url.origin !== 'https://loom.test') return route.abort();
  const file = url.pathname.slice(local ? 1 : '/loom-2028/'.length) || 'index.html';
  if (!/^(index\.html|styles\.css|js\/[\w-]+\.js)$/.test(file)) return route.abort();
  const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
  return route.fulfill({ path: resolve('public', file), contentType: contentType + '; charset=utf-8' });
});

const main = '#surface-host';
const peer = '#peer-host';
const click = selector => page.locator(selector).first().click();
const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const shot = async name => {
  if (!process.env.LOOM_SHOTS) return;
  await page.waitForTimeout(260);
  await page.screenshot({ path: resolve(process.env.LOOM_SHOTS, name + '.png'), animations: 'disabled' });
};
async function change(selector, value, commit = true) {
  await page.locator(selector).first().evaluate((el, args) => {
    el.focus();
    el.value = args.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    if (args.commit) el.dispatchEvent(new Event('change', { bubbles: true }));
  }, { value, commit });
  await paint();
}
const get = fn => page.evaluate(fn);
const caps = () => get(() => [...window.__loomApp.engine.surfaces.values()].map(s => s.dataModel.budgetCap));
const edgeCount = () => get(() => window.__loomApp.memory.edges.length);
const primarySlider = main + ' .a2ui-slider-wrap input';
const peerSlider = peer + ' .a2ui-slider-wrap input';

async function drag(selector) {
  const slider = page.locator(selector).first();
  await slider.scrollIntoViewIfNeeded();
  const rect = await slider.boundingBox();
  const y = rect.y + rect.height / 2;
  const start = await slider.evaluate(input => {
    const stats = { input: 0, change: 0, timestamps: [], running: true };
    window.dragStats = stats;
    input.addEventListener('input', () => stats.input++);
    input.addEventListener('change', () => stats.change++);
    requestAnimationFrame(function sample(time) {
      stats.timestamps.push(time);
      if (stats.running) requestAnimationFrame(sample);
    });
    return (+input.value - +input.min) / (+input.max - +input.min);
  });
  await page.mouse.move(rect.x + 8 + (rect.width - 16) * start, y);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width * .14, y, { steps: 36 });
  await page.mouse.move(rect.x + rect.width * .85, y, { steps: 40 });
  await page.mouse.up();
  await paint();
  const stats = await get(() => {
    const s = window.dragStats;
    s.running = false;
    const times = s.timestamps.slice(1).map((t, i) => t - s.timestamps[i]).sort((a, b) => a - b);
    return { inputs: s.input, commits: s.change, frames: times.length,
      medianMs: times[Math.floor(times.length / 2)], p95Ms: times[Math.floor(times.length * .95)],
      worstMs: times.at(-1), over25ms: times.filter(t => t > 25).length };
  });
  console.log('Pointer drag ' + selector, JSON.stringify(stats));
  assert.ok(stats.inputs >= 10);
  assert.equal(stats.commits, 1);
  assert.ok(await slider.evaluate(el => el === document.activeElement));
}
const reload = async () => {
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('loom_2028_state_v1') || '{}').peerId === window.__loomApp.peerId);
  await page.reload();
  await page.waitForSelector(peerSlider);
};

try {
  await page.goto('https://loom.test/loom-2028/');
  await page.waitForSelector('#surface-host [data-surface-action]');
  await shot('initial');
  const baseline = await page.evaluate(async () => {
    const host = document.querySelector('#surface-host');
    const grid = host.firstElementChild;
    const slider = host.querySelector('input[type="range"]');
    const details = host.querySelector('details');
    details.open = true;
    slider.focus();
    const costs = [];
    for (let i = 0; i < 48; i++) {
      await new Promise(requestAnimationFrame);
      const start = performance.now();
      const current = host.querySelector('input[type="range"]');
      current.value = 3000 + (i % 22) * 250;
      current.dispatchEvent(new Event('input', { bubbles: true }));
      costs.push(performance.now() - start);
    }
    host.querySelector('input[type="range"]').dispatchEvent(new Event('change', { bubbles: true }));
    costs.sort((a, b) => a - b);
    return { sameGrid: grid === host.firstElementChild, focus: slider === document.activeElement,
      expanded: details.isConnected && details.open, medianMs: costs[24], p95Ms: costs[45], maxMs: costs.at(-1) };
  });
  console.log('48 inputs, synchronous handler', baseline);
  assert.ok(baseline.sameGrid && baseline.focus && baseline.expanded);
  await click(main + ' details summary');
  await change(primarySlider, 6500);
  await click('#btn-pin-current');
  await click('#btn-pair');
  await shot('chooser');
  await click('button[value="sandbox"]');
  await page.waitForSelector(peerSlider);
  await change(peerSlider, 5000);
  assert.deepEqual(await caps(), [6500, 5000]);
  await click('[data-link="@mem/hardware/budget"]');
  await click('button[value="link"]');
  await paint();
  assert.deepEqual(await caps(), [6500, 6500]);
  const count = await edgeCount();
  await get(() => {
    window.grids = [...document.querySelectorAll('.a2ui-surface-grid')];
    window.rows = [...document.querySelectorAll('.a2ui-matrix-table tr')];
  });
  await change(peerSlider, 5700, false);
  assert.deepEqual(await caps(), [5700, 5700]);
  assert.equal(await edgeCount(), count);
  assert.equal(await page.locator(main + ' .a2ui-kpi-value').first().textContent(), '¥5,700');
  assert.equal(await page.locator(main + ' .is-over-budget').count(), 1);
  assert.equal(await page.locator(peer + ' .a2ui-budget-fill.is-alert').count(), 1);
  await change(peerSlider, 5800);
  assert.deepEqual(await caps(), [5800, 5800]);
  assert.equal(await edgeCount(), count + 1);
  assert.equal(await get(() => window.__loomApp.capsules[0].frames[1].payload.data.budgetCap), 6500);
  await drag(primarySlider);
  assert.equal(await edgeCount(), count + 2);
  const pair = await caps();
  assert.equal(pair[0], pair[1]);
  await change(primarySlider, 5800);
  await drag(main + ' .a2ui-weight-item input');
  await change(main + ' .a2ui-weight-item input', 80);
  assert.equal(await page.locator(main + ' .a2ui-weight-row strong').first().textContent(), '80');
  assert.equal(await page.locator('.score-cell').first().textContent(), await page.locator('.legend-item strong').first().textContent());
  const polygon = page.locator(main + ' polygon:not(.radar-ring)').first();
  const originalPoints = await polygon.getAttribute('points');
  const originalWidth = await page.locator(main + ' .a2ui-bar-fill').first().evaluate(el => el.style.width);
  const scoreInput = main + ' .a2ui-cell-input';
  await change(scoreInput, 10);
  assert.notEqual(await polygon.getAttribute('points'), originalPoints);
  assert.notEqual(await page.locator(main + ' .a2ui-bar-fill').first().evaluate(el => el.style.width), originalWidth);
  assert.equal(await page.locator(main + ' .score-pill').first().innerText(), (await page.locator(main + ' .score-cell').first().innerText()) + ' 分');
  await change(scoreInput, 58);
  assert.equal(await polygon.getAttribute('points'), originalPoints);
  assert.ok(await get(() => [...window.rows, ...window.grids].every(el => el.isConnected)));
  assert.match(await page.textContent('#plan-result'), /还差 ¥1,810/);
  await page.locator('#canvas-scroll').evaluate(el => { el.scrollTop = 0; });
  await page.waitForSelector('.toast', { state: 'detached' });
  await shot('paired');
  const edgesBeforePlan = await edgeCount();
  await click('#btn-use-price');
  await paint();
  assert.equal(await page.locator(peer + ' .a2ui-budget-row input').first().inputValue(), '5400');
  assert.equal(await page.locator(peer + ' .a2ui-kpi-value').nth(2).textContent(), '¥-1,810');
  assert.equal(await edgeCount(), edgesBeforePlan);
  await click('#btn-toggle-theme');
  assert.equal(await page.locator('.view-tab.is-active').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(24, 31, 42)');
  await shot('dark');
  await click('#btn-toggle-theme');
  assert.equal(await page.locator('.view-tab.is-active').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
  for (const width of [390, 768, 1100]) {
    await page.setViewportSize({ width, height: 860 });
    await shot('width' + width);
    const overflow = await get(() => ['.topbar', '#canvas-scroll', '.stage', '#surface-host', '#peer-host'].filter(selector => {
      const el = document.querySelector(selector);
      return el.scrollWidth > el.clientWidth + 1;
    }));
    assert.deepEqual(overflow, [], 'layout at ' + width + ': ' + overflow);
    if (width === 390) {
      await click('[data-jump=peer-pane]');
      assert.ok(await get(() => document.querySelector('#peer-pane').getBoundingClientRect().top < 360));
      await click('[data-jump=canvas-panes]');
    }
  }
  await page.setViewportSize({ width: 1440, height: 940 });
  await reload();
  assert.deepEqual(await caps(), [5800, 5800]);
  await change(primarySlider, 5400);
  assert.deepEqual(await caps(), [5400, 5400]);
  await click('#btn-swap');
  const set = await get(() => window.__loomApp.mcp.invoke('loom_update_surface_pointer', {
    pointer: '@mem/hardware/budget', value: 5750,
  }));
  assert.ok(set.ok);
  assert.deepEqual(await caps(), [5750, 5750]);
  await change(peerSlider, 5550);
  assert.deepEqual(await caps(), [5550, 5550]);
  assert.equal(await page.locator(primarySlider).inputValue(), '5550');
  await click('#btn-swap');
  const invalid = await get(() => window.__loomApp.mcp.invoke('loom_update_surface_pointer', {
    pointer: '@mem/travel/budget', value: 20,
  }));
  assert.equal(invalid.ok, false);
  assert.deepEqual(await caps(), [5550, 5550]);
  await click('#btn-toggle-inspector');
  await click('#btn-open-json-editor');
  const editor = page.locator('#surface-json-textarea');
  const edited = JSON.parse(await editor.inputValue());
  assert.ok(edited.components.some(c => c.props?.['@path'] === '@mem/hardware/budget'));
  edited.dataModel.budgetCap = 3500;
  await editor.fill(JSON.stringify(edited));
  await click('#btn-apply-json');
  assert.match(await page.textContent('#json-editor-msg'), /正在联动/);
  edited.dataModel.budgetCap = 5550;
  edited.title = '保留订阅的新标题';
  await editor.fill(JSON.stringify(edited));
  await click('#btn-apply-json');
  assert.equal(await get(() => window.__loomApp.getActiveSurface().title), edited.title);
  await click('#btn-toggle-inspector');
  const mcp = fact => page.evaluate(fact => window.__loomApp.mcp.invoke('loom_ingest_bitemporal_fact', { fact }), fact);
  assert.ok((await mcp('周末旅游预算 3000 元')).ok);
  assert.deepEqual(await caps(), [5550, 5550]);
  assert.ok((await mcp('硬件升级预算上限调到 5800 元')).ok);
  assert.deepEqual(await caps(), [5800, 5800]);
  await click('#btn-toggle-memory');
  const submit = async text => {
    await page.fill('#fact-ingest-input', text);
    await click('#fact-ingest-form button[type=submit]');
    await page.waitForSelector('#loom-dialog[open]');
  };
  const before = await edgeCount();
  await submit('预算 4200 元');
  await shot('conflict');
  await page.keyboard.press('Escape');
  assert.equal(await edgeCount(), before);
  await submit('预算 4200 元');
  await click('button[value=keep]');
  assert.equal(await edgeCount(), before + 1);
  await submit('预算 4500 元');
  await page.locator('.dialog-choice').filter({ hasText: '硬件' }).first().click();
  assert.deepEqual(await caps(), [4500, 4500]);
  await click('#btn-toggle-memory');
  await click('[data-link="@mem/hardware/budget"]');
  await change(peerSlider, 5100);
  assert.deepEqual(await caps(), [4500, 5100]);
  await click('#btn-unpair');
  await click('button[data-view=capsules]');
  await click('[data-mount-capsule]');
  assert.equal((await caps()).at(-1), 6500);
  const option = await get(() => window.__loomApp.mcp.invoke('loom_add_decision_option', {
    name: '测试新方案', price: 10000,
  }));
  assert.equal(option.optionCount, 5);
  assert.equal(await page.locator(main + ' tbody tr').count(), 5);
  await click('#btn-pair');
  await click('#dialog-choices button[value^=cap_]');
  assert.equal(await page.locator(peer + ' tbody tr').count(), 4);
  await click('#btn-unpair');
  await click('.intent-chip[data-intent*="专注"]');
  await page.waitForSelector(main + ' [data-bind-checkbox]');
  await page.waitForFunction(() => !document.querySelector('#btn-weave').disabled);
  await click('#btn-pair');
  await click('button[value=copy]');
  await click('[data-link="@mem/focus/workMinutes"]');
  await click('button[value=link]');
  await click(main + ' [data-timer-action=toggle]');
  await get(() => { window.clock = document.querySelector('#surface-host [data-timer-display]'); });
  await change(peerSlider, 55);
  await click(main + ' [data-bind-checkbox]');
  await paint();
  assert.equal(await page.locator(main + ' .a2ui-progress-thin div').evaluate(el => el.style.width), '33%');
  assert.equal(await page.locator(peer + ' [data-timer-display]').textContent(), '55:00');
  assert.equal(await page.locator(main + ' .a2ui-check-item.is-done').count(), 1);
  assert.equal(await page.locator(peer + ' .a2ui-check-item.is-done').count(), 0);
  await page.waitForFunction(() => window.clock.isConnected && window.clock.textContent.startsWith('39:'));
  await click(main + ' [data-timer-action=toggle]');
  await page.fill(main + ' input[name=title]', '验证结构变更');
  await click(main + ' [data-inline-add] button');
  assert.equal(await page.locator(main + ' [data-bind-checkbox]').count(), 4);
  await click('[data-morph-preset*="时间轴"]');
  const firstNode = page.locator(main + ' [data-cycle-milestone]').first();
  const oldStatus = await firstNode.innerText();
  await firstNode.click();
  await paint();
  assert.notEqual(await firstNode.innerText(), oldStatus);
  await click('#btn-dissolve-current');
  assert.equal(await page.locator('.a2ui-surface-grid').count(), 1);
  assert.equal(await get(() => window.__loomApp.engine.timers.size), 0);
  console.log('Paired views, graph, WebMCP, storage, capsule, focus and morph passed');

  // Static mode reset must not resurrect sample surfaces or write into the old graph.
  await click('button[data-view=capsules]');
  await click('#btn-clear-blank');
  assert.equal(await edgeCount(), 0);
  assert.ok((await mcp('旅行预算 2600 元')).ok);
  assert.equal(await edgeCount(), 1);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('loom_2028_state_v1'))?.surfaceBundles.length === 0);
  await page.reload();
  await page.waitForSelector('#welcome-empty');
  assert.equal(await edgeCount(), 1);
  await page.fill('#intent-input', '周末旅游预算分配');
  await click('#btn-weave');
  await page.waitForSelector(main + ' [data-surface-action]');
  assert.deepEqual(await caps(), [2600]);
  await change(primarySlider, 2450);
  await click(main + ' [data-surface-action=commitConclusion]');
  await page.waitForFunction(() => window.__loomApp.memory.edges.at(-1).value === 2450);
  assert.equal(await get(() => window.__loomApp.memory.edges.at(-1).scope), 'travel');
  await click('button[data-view=capsules]');
  await click('#btn-reset-demo');
  await page.waitForSelector(main + ' [data-surface-action]');
  assert.equal(await edgeCount(), createSeedMemoryState().edges.length);
  assert.ok((await mcp('周末旅游预算 2800 元')).ok);
  assert.equal(await get(() => window.__loomApp.memory.edges.find(e => e.id === 'mem_10').status), 'active');

  // Local backend protocol simulated entirely inside Playwright, with v1-shaped data.
  const engine = new A2UIEngine();
  const frames = await new AIRuntime().generateSurfaceFrames({ intent: '对比显卡', engine });
  const first = await engine.streamFrames(frames, null, 0);
  const bundle = engine.exportSurfaceBundle(first.id);
  delete bundle[0].payload.memoryBindings;
  bundle[1].payload.data.options[1].note = '16GB 显存甜点，正好卡在 ¥6,500 当前预算线内';
  backendState = { memory: createSeedMemoryState(), capsules: [], surfaceBundles: [bundle] };
  await page.goto('http://127.0.0.1:4288/');
  await page.waitForSelector(primarySlider);
  await page.waitForTimeout(500);
  assert.equal(writes, 0);
  assert.ok(!(await page.innerText(main)).includes('正好卡在'));
  assert.equal(await get(() => window.__loomApp.memory.edges.find(e => e.id === 'mem_10').scope), 'hardware');
  await click('#btn-pair');
  await click('button[value=sandbox]');
  await click('[data-link="@mem/hardware/budget"]');
  await click('button[value=link]');
  const saved = page.waitForRequest(r => r.url().endsWith('/api/state') && r.method() === 'POST' && r.postDataJSON().memory.edges.at(-1).value === 5650);
  await change(primarySlider, 5650);
  await saved;
  await page.reload();
  await page.waitForSelector(peerSlider);
  assert.deepEqual(await caps(), [5650, 5650]);
  assert.ok((await page.locator('#wire-log .wire-frame').count()) > 0);
  assert.ok((await mcp('硬件预算 6000 元')).ok);
  assert.deepEqual(await caps(), [6000, 6000]);
  console.log('Blank reset, travel writeback, v1 load and simulated state API passed');
  assert.deepEqual(errors, []);
} catch (error) {
  await shot('failure');
  throw error;
} finally {
  await browser.close();
}
